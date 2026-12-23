import { createHash } from 'node:crypto';
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { createZipArchive, readZipArchive } from '../config/zip.js';
import {
  commitGoalChanges,
  deleteGoalWorkspaceResources,
  ensureGoalWorkspace,
  ensureWorkspaceThread,
  getAppKv,
  hydrateBoardConfigJson,
  makeAppKvSpillPointer,
  openAiloraDatabase,
  putAppKv,
  readGoalWorkspaceFile,
  runMigrations,
  withImmediateTx,
} from '../db/index.js';
import { exportBackupZip, planAndRestoreBackup } from '../interaction/backup.js';

const NOW = '2026-12-20T10:00:00.000Z';
const cleanups: Array<() => void> = [];
afterEach(() => {
  for (const fn of cleanups.splice(0).reverse()) fn();
});

function sourceFixture() {
  const dir = mkdtempSync(join(tmpdir(), 'ailora-phase4-bak-src-'));
  const db = openAiloraDatabase({ dbPath: ':memory:' });
  runMigrations(db);
  cleanups.push(() => {
    db.close();
    rmSync(dir, { recursive: true, force: true });
  });
  db.prepare(
    `INSERT INTO goals (id, kind, parent_id, title, status, thread_id, created_at, updated_at)
     VALUES ('gol_bak', 'goal', NULL, '备份目标', 'active', 'thread_main', ?, ?)`,
  ).run(NOW, NOW);
  db.prepare(
    `INSERT INTO boards (
       id, slug, title, icon, kind, pinned_to_rail, sort_order, config_json, created_at, updated_at
     ) VALUES ('brd_bak', 'bak-app', '备份应用', 'check', 'html_app', 1, 0, ?, ?, ?)`,
  ).run('{"html":"<p>bak</p>"}', NOW, NOW);
  const ws = withImmediateTx(db, () => ensureGoalWorkspace(db, { goalId: 'gol_bak', nowIso: NOW }));
  const boardWs = ensureWorkspaceThread(db, {
    ownerKind: 'board',
    ownerId: 'brd_bak',
    nowIso: NOW,
  });
  db.prepare(
    `INSERT INTO messages (id, thread_id, role, content_json, created_at)
     VALUES ('msg_ws_bak', ?, 'user', '{"text":"workspace process"}', ?)`,
  ).run(ws.workspace_thread_id!, NOW);
  const c1 = commitGoalChanges(db, dir, {
    goalId: 'gol_bak',
    baseRev: 0,
    messageMd: 'v1',
    changes: [{ path: 'docs/readme.md', content: '# Goal snapshot' }],
    nowIso: NOW,
  });
  expect(c1.ok).toBe(true);
  const c2 = commitGoalChanges(db, dir, {
    goalId: 'gol_bak',
    baseRev: 1,
    changes: [
      { path: 'docs/readme.md', content: '# Goal snapshot v2' },
      { path: 'out/data.json', content: '{"ok":true}' },
    ],
    nowIso: NOW,
  });
  expect(c2.ok).toBe(true);
  const goalSpill = putAppKv(db, dir, {
    ownerKind: 'goal',
    ownerId: 'gol_bak',
    key: 'big',
    valueJson: JSON.stringify({ payload: 'g'.repeat(140 * 1024) }),
    updatedAt: NOW,
  });
  expect(goalSpill.ok).toBe(true);
  const boardSpill = putAppKv(db, dir, {
    ownerKind: 'board',
    ownerId: 'brd_bak',
    key: 'telemetry',
    valueJson: JSON.stringify({ samples: 'b'.repeat(140 * 1024) }),
    dataClass: 'telemetry_snapshot',
    updatedAt: NOW,
  });
  expect(boardSpill.ok).toBe(true);
  const boardState = putAppKv(db, dir, {
    ownerKind: 'board',
    ownerId: 'brd_bak',
    key: 'counter',
    value: { n: 7 },
    updatedAt: NOW,
  });
  expect(boardState.ok).toBe(true);
  return { dir, db, ws, boardWs };
}

function targetDb() {
  const dir = mkdtempSync(join(tmpdir(), 'ailora-phase4-bak-tgt-'));
  const db = openAiloraDatabase({ dbPath: ':memory:' });
  runMigrations(db);
  cleanups.push(() => {
    db.close();
    rmSync(dir, { recursive: true, force: true });
  });
  return { dir, db };
}

interface MutableBackupSnapshot {
  memories: {
    goals: Array<Record<string, unknown>>;
    app_kv?: Array<Record<string, unknown>>;
  };
  boards_apps: {
    boards: Array<Record<string, unknown>>;
    app_kv?: Array<Record<string, unknown>>;
  };
}

function rebuildZipSnapshot(
  entries: readonly { path: string; data: Buffer }[],
  mutateSnapshot: (snapshot: MutableBackupSnapshot) => void,
  mutateEntries?: (entries: Array<{ path: string; data: Buffer }>) => void,
): Buffer {
  const cloned = entries.map((entry) => ({ path: entry.path, data: Buffer.from(entry.data) }));
  const snapshotEntry = cloned.find((entry) => entry.path === 'snapshot.json')!;
  const snapshot = JSON.parse(snapshotEntry.data.toString('utf8')) as MutableBackupSnapshot;
  mutateSnapshot(snapshot);
  const nextSnapshotText = JSON.stringify(snapshot);
  snapshotEntry.data = Buffer.from(nextSnapshotText, 'utf8');
  const manifestEntry = cloned.find((entry) => entry.path === 'manifest.json')!;
  const manifest = JSON.parse(manifestEntry.data.toString('utf8')) as Record<string, unknown>;
  manifest['snapshot_sha256'] = createHash('sha256').update(nextSnapshotText, 'utf8').digest('hex');
  manifestEntry.data = Buffer.from(JSON.stringify(manifest), 'utf8');
  mutateEntries?.(cloned);
  return createZipArchive(cloned);
}

function legacyBoardsZipFrom(
  entries: readonly { path: string; data: Buffer }[],
  configJson: string,
): Buffer {
  return rebuildZipSnapshot(
    entries,
    (snapshot) => {
      const boardsApps = snapshot.boards_apps as {
        boards: Array<Record<string, unknown>>;
        app_kv?: Array<Record<string, unknown>>;
      };
      delete boardsApps.app_kv;
      const board = boardsApps.boards.find((row) => row['id'] === 'brd_bak')!;
      delete board['workspace_thread_id'];
      board['config_json'] = configJson;
    },
    (cloned) => {
      for (let index = cloned.length - 1; index >= 0; index -= 1) {
        if (cloned[index]!.path.startsWith('files/data/')) cloned.splice(index, 1);
      }
    },
  );
}

describe('ADR-0072 backup/restore/Day-0 workspace protections', () => {
  it('round-trips workspace threads, Goal CAS revisions/blobs, app_kv classes, and spill blobs with checksum validation', async () => {
    const src = sourceFixture();
    const target = targetDb();
    const backup = exportBackupZip(src.db, src.dir, ['conversations', 'memories', 'boards_apps']);
    const paths = readZipArchive(backup.buffer).map((entry) => entry.path);
    expect(paths.some((path) => path.startsWith('files/data/goals/gol_bak/blobs/'))).toBe(true);
    expect(paths.some((path) => path.startsWith('files/data/workspaces/goal/gol_bak/blobs/'))).toBe(
      true,
    );
    expect(
      paths.some((path) => path.startsWith('files/data/workspaces/board/brd_bak/blobs/')),
    ).toBe(true);
    expect(backup.manifest).toMatchObject({ counts: { workspace_blobs: expect.any(Number) } });

    const dry = await planAndRestoreBackup(
      target.db,
      target.dir,
      { format: 'zip', zipBuffer: backup.buffer },
      true,
    );
    expect(dry.dry_run).toBe(true);
    expect(
      target.db.prepare("SELECT COUNT(*) AS cnt FROM threads WHERE kind = 'workspace'").get(),
    ).toEqual({
      cnt: 0,
    });

    const restored = await planAndRestoreBackup(
      target.db,
      target.dir,
      { format: 'zip', zipBuffer: backup.buffer },
      false,
    );
    expect(restored.ok).toBe(true);
    const wsRows = target.db
      .prepare("SELECT id, kind, title FROM threads WHERE kind = 'workspace' ORDER BY id")
      .all() as Array<{ id: string; kind: string; title: string }>;
    expect(wsRows).toHaveLength(2);
    expect(wsRows.every((row) => row.kind === 'workspace')).toBe(true);
    expect(
      target.db.prepare("SELECT COUNT(*) AS cnt FROM threads WHERE kind = 'branch'").get(),
    ).toEqual({ cnt: 0 });
    expect(
      target.db.prepare('SELECT kind FROM threads WHERE id = ?').get(src.ws.workspace_thread_id!),
    ).toEqual({ kind: 'workspace' });
    expect(
      target.db.prepare('SELECT workspace_thread_id FROM goals WHERE id = ?').get('gol_bak'),
    ).toEqual({ workspace_thread_id: src.ws.workspace_thread_id });
    expect(
      target.db.prepare('SELECT workspace_thread_id FROM boards WHERE id = ?').get('brd_bak'),
    ).toEqual({ workspace_thread_id: src.boardWs.threadId });
    expect(
      target.db.prepare("SELECT COUNT(*) AS cnt FROM messages WHERE id = 'msg_ws_bak'").get(),
    ).toEqual({ cnt: 1 });
    expect(
      target.db.prepare("SELECT head_rev FROM goal_workspaces WHERE goal_id = 'gol_bak'").get(),
    ).toEqual({ head_rev: 2 });
    expect(
      target.db
        .prepare('SELECT COUNT(*) AS cnt FROM goal_workspace_revisions WHERE goal_id = ?')
        .get('gol_bak'),
    ).toEqual({ cnt: 2 });
    expect(
      readGoalWorkspaceFile(target.db, target.dir, {
        goalId: 'gol_bak',
        path: 'docs/readme.md',
        rev: 2,
      }).data.toString(),
    ).toBe('# Goal snapshot v2');
    expect(
      readGoalWorkspaceFile(target.db, target.dir, {
        goalId: 'gol_bak',
        path: 'docs/readme.md',
        rev: 1,
      }).data.toString(),
    ).toBe('# Goal snapshot');
    const goalKv = getAppKv(target.db, target.dir, 'goal', 'gol_bak', 'big');
    expect(goalKv?.spilled).toBe(true);
    expect(goalKv?.data_class).toBe('user_data');
    const boardKv = getAppKv(target.db, target.dir, 'board', 'brd_bak', 'telemetry');
    expect(boardKv?.spilled).toBe(true);
    expect(boardKv?.data_class).toBe('telemetry_snapshot');
    expect(getAppKv(target.db, target.dir, 'board', 'brd_bak', 'counter')?.value).toEqual({ n: 7 });
    expect(target.db.prepare('PRAGMA foreign_key_check').all()).toEqual([]);
  });

  it('rejects tampered Goal and spill blobs with failed checksum validation', async () => {
    const src = sourceFixture();
    const backup = exportBackupZip(src.db, src.dir, ['conversations', 'memories', 'boards_apps']);
    const entries = readZipArchive(backup.buffer).map((entry) => ({
      path: entry.path,
      data: entry.data,
    }));

    // Tamper a Goal blob.
    const tamperedGoal = createZipArchive(
      entries.map((entry) => {
        if (!entry.path.startsWith('files/data/goals/')) return entry;
        const copy = Buffer.from(entry.data);
        copy[0] = (copy[0] ?? 0) ^ 0xff;
        return { ...entry, data: copy };
      }),
    );
    const bad1 = targetDb();
    await expect(
      planAndRestoreBackup(bad1.db, bad1.dir, { format: 'zip', zipBuffer: tamperedGoal }, false),
    ).rejects.toThrow(/failed checksum|validation|SHA-256/i);
    expect(bad1.db.prepare('SELECT COUNT(*) AS cnt FROM goals').get()).toEqual({ cnt: 0 });

    // Tamper a spill blob.
    const tamperedSpill = createZipArchive(
      entries.map((entry) => {
        if (!entry.path.startsWith('files/data/workspaces/board/brd_bak/blobs/')) return entry;
        const copy = Buffer.from(entry.data);
        copy[0] = (copy[0] ?? 0) ^ 0xff;
        return { ...entry, data: copy };
      }),
    );
    const bad2 = targetDb();
    await expect(
      planAndRestoreBackup(bad2.db, bad2.dir, { format: 'zip', zipBuffer: tamperedSpill }, false),
    ).rejects.toThrow(/failed checksum|validation|SHA-256/i);
    expect(bad2.db.prepare('SELECT COUNT(*) AS cnt FROM goals').get()).toEqual({ cnt: 0 });
  });

  it('rejects missing referenced blobs and unreferenced extra blobs', async () => {
    const src = sourceFixture();
    const backup = exportBackupZip(src.db, src.dir, ['conversations', 'memories', 'boards_apps']);
    const entries = readZipArchive(backup.buffer).map((entry) => ({
      path: entry.path,
      data: entry.data,
    }));

    // Missing referenced spill blob.
    const missingBlob = createZipArchive(
      entries.filter(
        (entry) => !entry.path.startsWith('files/data/workspaces/board/brd_bak/blobs/'),
      ),
    );
    const bad3 = targetDb();
    await expect(
      planAndRestoreBackup(bad3.db, bad3.dir, { format: 'zip', zipBuffer: missingBlob }, false),
    ).rejects.toThrow(/missing|validation/i);

    // Extra unreferenced blob.
    const extraBlob = createZipArchive([
      ...entries,
      {
        path: `files/data/goals/gol_bak/blobs/${'9'.repeat(64)}`,
        data: Buffer.from('orphan'),
      },
    ]);
    const bad4 = targetDb();
    await expect(
      planAndRestoreBackup(bad4.db, bad4.dir, { format: 'zip', zipBuffer: extraBlob }, false),
    ).rejects.toThrow(/unreferenced|validation/i);
  });

  it('fails closed when a scoped restore omits a referenced workspace thread', async () => {
    const src = sourceFixture();
    const backup = exportBackupZip(src.db, src.dir, ['conversations', 'memories', 'boards_apps']);

    // Scoped memories restore omits the referenced workspace thread -> structured conflict.
    const bad5 = targetDb();
    await expect(
      planAndRestoreBackup(
        bad5.db,
        bad5.dir,
        { format: 'zip', zipBuffer: backup.buffer, scopes: ['memories'] },
        false,
      ),
    ).rejects.toMatchObject({
      details: {
        conflict: 'missing_workspace_thread',
      },
    });
    expect(bad5.db.prepare('SELECT COUNT(*) AS cnt FROM goals').get()).toEqual({ cnt: 0 });

    // Setup a missing-thread error path despite existing main thread in target.
    const bad6 = targetDb();
    await expect(
      planAndRestoreBackup(
        bad6.db,
        bad6.dir,
        { format: 'zip', zipBuffer: backup.buffer, scopes: ['memories'] },
        false,
      ),
    ).rejects.toThrow(/workspace thread/i);
  });

  it('restores legacy backups without re-backfilling boards.config_json.state over new app_kv rows', async () => {
    const src = sourceFixture();
    const backup = exportBackupZip(src.db, src.dir, ['boards_apps']);
    const entries = readZipArchive(backup.buffer).map((entry) => ({
      path: entry.path,
      data: entry.data,
    }));
    const snapshotEntry = entries.find((entry) => entry.path === 'snapshot.json')!;
    const snapshot = JSON.parse(snapshotEntry.data.toString('utf8')) as Record<string, unknown>;
    const boardsApps = snapshot['boards_apps'] as Record<string, unknown>;
    delete boardsApps['app_kv'];
    // Simulate a pre-Phase-4 backup whose board config_json carries legacy state only.
    const boards = boardsApps['boards'] as Array<Record<string, unknown>>;
    const board = boards.find((row) => row['id'] === 'brd_bak')!;
    delete board['workspace_thread_id'];
    board['config_json'] = JSON.stringify({
      html: '<p>bak</p>',
      state: { legacy_key: 'from-old-backup', huge: 'x'.repeat(512 * 1024) },
    });
    const nextSnapshotText = JSON.stringify(snapshot);
    entries.splice(entries.indexOf(snapshotEntry), 1, {
      path: 'snapshot.json',
      data: Buffer.from(nextSnapshotText, 'utf8'),
    });
    const manifestEntry = entries.find((entry) => entry.path === 'manifest.json');
    expect(manifestEntry).toBeTruthy();
    const manifest = JSON.parse(manifestEntry!.data.toString('utf8')) as Record<string, unknown>;
    manifest['snapshot_sha256'] = createHash('sha256')
      .update(nextSnapshotText, 'utf8')
      .digest('hex');
    entries.splice(entries.indexOf(manifestEntry!), 1, {
      path: 'manifest.json',
      data: Buffer.from(JSON.stringify(manifest), 'utf8'),
    });
    // Drop data blobs from the legacy archive (old backups never included spill blobs).
    const legacyZip = createZipArchive(
      entries.filter((entry) => !entry.path.startsWith('files/data/')),
    );

    const target = targetDb();
    target.db
      .prepare(
        `INSERT INTO threads (id, kind, title, pinned, created_at, updated_at)
         VALUES ('thr_ws_keep', 'workspace', '保留工作区线程', 0, ?, ?)`,
      )
      .run(NOW, NOW);
    target.db
      .prepare(
        `INSERT INTO boards (
         id, slug, title, icon, kind, pinned_to_rail, sort_order, config_json, created_at, updated_at,
         workspace_thread_id
       ) VALUES ('brd_bak', 'bak-app', '新应用', 'check', 'html_app', 1, 0, '{"html":"<p>new</p>"}', ?, ?, 'thr_ws_keep')`,
      )
      .run(NOW, NOW);
    const fresh = putAppKv(target.db, target.dir, {
      ownerKind: 'board',
      ownerId: 'brd_bak',
      key: 'new_key',
      value: { keep: true },
      updatedAt: NOW,
    });
    expect(fresh.ok).toBe(true);

    const restored = await planAndRestoreBackup(
      target.db,
      target.dir,
      { format: 'zip', zipBuffer: legacyZip, scopes: ['boards_apps'] },
      false,
    );
    expect(restored.ok).toBe(true);
    expect(getAppKv(target.db, target.dir, 'board', 'brd_bak', 'new_key')?.value).toEqual({
      keep: true,
    });
    expect(getAppKv(target.db, target.dir, 'board', 'brd_bak', 'legacy_key')).toBeNull();
    expect(
      target.db
        .prepare(
          "SELECT COUNT(*) AS cnt FROM app_kv WHERE owner_kind = 'board' AND owner_id = 'brd_bak'",
        )
        .get(),
    ).toEqual({ cnt: 1 });
    const row = target.db.prepare("SELECT config_json FROM boards WHERE id = 'brd_bak'").get() as {
      config_json: string;
    };
    const hydrated = JSON.parse(
      hydrateBoardConfigJson(target.db, target.dir, {
        id: 'brd_bak',
        config_json: row.config_json,
      }),
    ) as { state: Record<string, unknown> };
    expect(hydrated.state).toEqual({ new_key: { keep: true } });
    // Legacy backups without workspace_thread_id must not erase an existing target binding.
    expect(
      target.db.prepare("SELECT workspace_thread_id FROM boards WHERE id = 'brd_bak'").get(),
    ).toEqual({ workspace_thread_id: 'thr_ws_keep' });
  });

  it('normalizes legacy boards.config_json.state into app_kv on an empty target, spilling large values', async () => {
    const src = sourceFixture();
    const backup = exportBackupZip(src.db, src.dir, ['boards_apps']);
    const entries = readZipArchive(backup.buffer).map((entry) => ({
      path: entry.path,
      data: entry.data,
    }));
    const huge = 'h'.repeat(132 * 1024);
    const legacyZip = legacyBoardsZipFrom(
      entries,
      `{"html":"<p>bak</p>","state":{"legacy_key":"from-old-backup","huge":"${huge}","overflow":9.0e+999}}`,
    );

    const target = targetDb();
    const restored = await planAndRestoreBackup(
      target.db,
      target.dir,
      { format: 'zip', zipBuffer: legacyZip, scopes: ['boards_apps'] },
      false,
    );
    expect(restored.ok).toBe(true);
    expect(restored.counts['app_kv_board']).toBe(3);

    const small = getAppKv(target.db, target.dir, 'board', 'brd_bak', 'legacy_key');
    expect(small).toMatchObject({
      value: 'from-old-backup',
      data_class: 'user_data',
      spilled: false,
      version: 1,
      updated_at: NOW,
    });
    const large = getAppKv(target.db, target.dir, 'board', 'brd_bak', 'huge');
    expect(large?.spilled).toBe(true);
    expect(large?.data_class).toBe('user_data');
    expect(large?.value).toBe(huge);
    const overflow = getAppKv(target.db, target.dir, 'board', 'brd_bak', 'overflow');
    expect(overflow?.value_overflow).toBe(true);
    expect(overflow?.overflow_numbers).toEqual(['9.0e+999']);
    expect(overflow?.value_json).toContain('9.0e+999');

    const pointerRow = target.db
      .prepare(
        "SELECT value_json FROM app_kv WHERE owner_kind = 'board' AND owner_id = 'brd_bak' AND key = 'huge'",
      )
      .get() as { value_json: string };
    const pointer = JSON.parse(pointerRow.value_json) as { sha256: string };
    expect(
      existsSync(
        join(target.dir, 'data', 'workspaces', 'board', 'brd_bak', 'blobs', pointer.sha256),
      ),
    ).toBe(true);

    const boardRow = target.db
      .prepare("SELECT config_json FROM boards WHERE id = 'brd_bak'")
      .get() as { config_json: string };
    const storedConfig = JSON.parse(boardRow.config_json) as Record<string, unknown>;
    const frozenState = storedConfig['state'] as Record<string, unknown>;
    expect(frozenState['legacy_key']).toBe('from-old-backup');
    expect(frozenState['huge']).toBe(huge);
    expect(boardRow.config_json).toContain('"overflow":9.0e+999');
    const hydrated = JSON.parse(
      hydrateBoardConfigJson(target.db, target.dir, {
        id: 'brd_bak',
        config_json: boardRow.config_json,
      }),
    ) as { state: Record<string, unknown> };
    expect(hydrated.state['legacy_key']).toBe('from-old-backup');
    expect(typeof hydrated.state['huge']).toBe('string');
    expect(target.db.prepare('PRAGMA foreign_key_check').all()).toEqual([]);

    // A transaction failure after generating the legacy spill blob removes that new blob too.
    const failedTarget = targetDb();
    failedTarget.db.exec(
      `CREATE TRIGGER fail_legacy_state BEFORE INSERT ON app_kv
       WHEN NEW.key = 'legacy_key'
       BEGIN SELECT RAISE(ABORT, 'forced legacy failure'); END;`,
    );
    await expect(
      planAndRestoreBackup(
        failedTarget.db,
        failedTarget.dir,
        { format: 'zip', zipBuffer: legacyZip, scopes: ['boards_apps'] },
        false,
      ),
    ).rejects.toThrow(/forced legacy failure/i);
    const failedBlobDir = join(failedTarget.dir, 'data', 'workspaces', 'board', 'brd_bak', 'blobs');
    expect(existsSync(failedBlobDir) ? readdirSync(failedBlobDir) : []).toEqual([]);
  });

  it('skips newer non-user_data app_kv collisions and invalid legacy keys while preserving the frozen archive', async () => {
    const src = sourceFixture();
    const backup = exportBackupZip(src.db, src.dir, ['boards_apps']);
    const entries = readZipArchive(backup.buffer).map((entry) => ({
      path: entry.path,
      data: entry.data,
    }));
    const longKey = 'k'.repeat(129);
    const nulKey = 'bad\u0000key';
    const legacyConfig = JSON.stringify({
      html: '<p>bak</p>',
      state: {
        legacy_only: 'from-old-backup',
        cache_hit: 'legacy-cache',
        [longKey]: 'long-key-value',
        [nulKey]: 'nul-key-value',
      },
    });
    const legacyZip = legacyBoardsZipFrom(entries, legacyConfig);

    const target = targetDb();
    target.db
      .prepare(
        `INSERT INTO boards (
           id, slug, title, icon, kind, pinned_to_rail, sort_order, config_json, created_at, updated_at
         ) VALUES ('brd_bak', 'bak-app', '新应用', 'check', 'html_app', 1, 0, '{}', ?, ?)`,
      )
      .run(NOW, NOW);
    const newerCache = putAppKv(target.db, target.dir, {
      ownerKind: 'board',
      ownerId: 'brd_bak',
      key: 'cache_hit',
      value: { newer: true },
      dataClass: 'cache',
      updatedAt: '2026-12-20T11:00:00.000Z',
    });
    expect(newerCache.ok).toBe(true);

    const restored = await planAndRestoreBackup(
      target.db,
      target.dir,
      { format: 'zip', zipBuffer: legacyZip, scopes: ['boards_apps'] },
      false,
    );
    expect(restored.ok).toBe(true);
    expect(restored.counts['legacy_board_state_keys_skipped']).toBe(2);
    expect(restored.counts['app_kv_board']).toBe(1);
    const cacheRow = getAppKv(target.db, target.dir, 'board', 'brd_bak', 'cache_hit');
    expect(cacheRow).toMatchObject({
      value: { newer: true },
      data_class: 'cache',
      version: 1,
      updated_at: '2026-12-20T11:00:00.000Z',
    });
    expect(getAppKv(target.db, target.dir, 'board', 'brd_bak', 'legacy_only')?.value).toBe(
      'from-old-backup',
    );
    expect(
      target.db
        .prepare(
          "SELECT COUNT(*) AS cnt FROM app_kv WHERE owner_kind = 'board' AND owner_id = 'brd_bak'",
        )
        .get(),
    ).toEqual({ cnt: 2 });

    const boardRow = target.db
      .prepare("SELECT config_json FROM boards WHERE id = 'brd_bak'")
      .get() as { config_json: string };
    const storedConfig = JSON.parse(boardRow.config_json) as Record<string, unknown>;
    const frozen = storedConfig['state'] as Record<string, unknown>;
    expect(Object.prototype.hasOwnProperty.call(frozen, longKey)).toBe(true);
    expect(Object.prototype.hasOwnProperty.call(frozen, nulKey)).toBe(true);
    expect(frozen['legacy_only']).toBe('from-old-backup');
    expect(frozen['cache_hit']).toBe('legacy-cache');
    const hydrated = JSON.parse(
      hydrateBoardConfigJson(target.db, target.dir, {
        id: 'brd_bak',
        config_json: boardRow.config_json,
      }),
    ) as { state: Record<string, unknown> };
    expect(hydrated.state).toEqual({ legacy_only: 'from-old-backup' });
  });

  it('cleans earlier newly written CAS blobs when a later blob write fails before the transaction', async () => {
    const src = sourceFixture();
    const backup = exportBackupZip(src.db, src.dir, ['conversations', 'memories', 'boards_apps']);
    const entries = readZipArchive(backup.buffer).map((entry) => ({
      path: entry.path,
      data: entry.data,
    }));
    const snapshot = JSON.parse(
      entries.find((entry) => entry.path === 'snapshot.json')!.data.toString('utf8'),
    ) as { memories: { goal_files: Array<{ blob_sha256: string }> } };
    const firstSha = snapshot.memories.goal_files[0]!.blob_sha256;
    const secondSha = snapshot.memories.goal_files[1]!.blob_sha256;
    expect(firstSha).not.toBe(secondSha);

    const target = targetDb();
    const firstPath = join(target.dir, 'data', 'goals', 'gol_bak', 'blobs', firstSha);
    const secondPath = join(target.dir, 'data', 'goals', 'gol_bak', 'blobs', secondSha);
    mkdirSync(join(target.dir, 'data', 'goals', 'gol_bak', 'blobs'), { recursive: true });
    writeFileSync(secondPath, 'preexisting collision', 'utf8');

    await expect(
      planAndRestoreBackup(
        target.db,
        target.dir,
        { format: 'zip', zipBuffer: backup.buffer },
        false,
      ),
    ).rejects.toThrow(/collision/i);
    // The first newly written blob is removed; the pre-existing conflicting file is untouched.
    expect(existsSync(firstPath)).toBe(false);
    expect(readdirSync(join(target.dir, 'data', 'goals', 'gol_bak', 'blobs'))).toEqual([secondSha]);
    expect(target.db.prepare('SELECT COUNT(*) AS cnt FROM goals').get()).toEqual({ cnt: 0 });
  });

  it('never demotes an existing unbound workspace thread to branch during restore', async () => {
    const src = sourceFixture();
    src.db
      .prepare(
        `INSERT INTO threads (id, kind, title, pinned, created_at, updated_at)
         VALUES ('thr_collide', 'branch', '恢复的临时对话', 0, ?, ?)`,
      )
      .run(NOW, NOW);
    const backup = exportBackupZip(src.db, src.dir, ['conversations']);
    const target = targetDb();
    target.db
      .prepare(
        `INSERT INTO threads (id, kind, title, pinned, created_at, updated_at)
         VALUES ('thr_collide', 'workspace', '未绑定的工作区', 0, ?, ?)`,
      )
      .run(NOW, NOW);
    const restored = await planAndRestoreBackup(
      target.db,
      target.dir,
      { format: 'zip', zipBuffer: backup.buffer, scopes: ['conversations'] },
      false,
    );
    expect(restored.ok).toBe(true);
    expect(
      target.db.prepare("SELECT kind, title FROM threads WHERE id = 'thr_collide'").get(),
    ).toEqual({ kind: 'workspace', title: '恢复的临时对话' });
  });

  it('rejects malformed or mismatched Goal revision manifests during restore', async () => {
    const src = sourceFixture();
    const backup = exportBackupZip(src.db, src.dir, ['conversations', 'memories', 'boards_apps']);
    const entries = readZipArchive(backup.buffer).map((entry) => ({
      path: entry.path,
      data: entry.data,
    }));
    const rebuild = (
      mutate: (snapshot: {
        memories: {
          goal_workspace_revisions: Array<Record<string, unknown>>;
          goal_files: Array<Record<string, unknown>>;
        };
      }) => void,
    ): Buffer => {
      const cloned = entries.map((entry) => ({ path: entry.path, data: Buffer.from(entry.data) }));
      const snapshotEntry = cloned.find((entry) => entry.path === 'snapshot.json')!;
      const snapshot = JSON.parse(snapshotEntry.data.toString('utf8')) as {
        memories: {
          goal_workspace_revisions: Array<Record<string, unknown>>;
          goal_files: Array<Record<string, unknown>>;
        };
      };
      mutate(snapshot);
      const nextSnapshotText = JSON.stringify(snapshot);
      snapshotEntry.data = Buffer.from(nextSnapshotText, 'utf8');
      const manifestEntry = cloned.find((entry) => entry.path === 'manifest.json')!;
      const manifest = JSON.parse(manifestEntry.data.toString('utf8')) as Record<string, unknown>;
      manifest['snapshot_sha256'] = createHash('sha256')
        .update(nextSnapshotText, 'utf8')
        .digest('hex');
      manifestEntry.data = Buffer.from(JSON.stringify(manifest), 'utf8');
      return createZipArchive(cloned);
    };

    const malformed = rebuild((snapshot) => {
      snapshot.memories.goal_workspace_revisions[0]!['manifest_json'] = '{bad';
    });
    const t1 = targetDb();
    await expect(
      planAndRestoreBackup(t1.db, t1.dir, { format: 'zip', zipBuffer: malformed }, false),
    ).rejects.toThrow(/invalid manifest/i);
    expect(t1.db.prepare('SELECT COUNT(*) AS cnt FROM goals').get()).toEqual({ cnt: 0 });

    const mismatch = rebuild((snapshot) => {
      const revision = snapshot.memories.goal_workspace_revisions.find(
        (entry) => entry['rev'] === 2,
      )!;
      const manifest = JSON.parse(String(revision['manifest_json'])) as {
        version: number;
        files: Array<Record<string, unknown>>;
      };
      const manifestFile = manifest.files.find((entry) => entry['path'] === 'docs/readme.md')!;
      manifestFile['bytes'] = Number(manifestFile['bytes']) + 1;
      revision['manifest_json'] = JSON.stringify(manifest);
    });
    const t2 = targetDb();
    await expect(
      planAndRestoreBackup(t2.db, t2.dir, { format: 'zip', zipBuffer: mismatch }, false),
    ).rejects.toThrow(/does not match goal_files/i);
    expect(t2.db.prepare('SELECT COUNT(*) AS cnt FROM goals').get()).toEqual({ cnt: 0 });
  });

  it('rejects path-like owner ids in backups and refuses unsafe workspace deletion paths', async () => {
    const src = sourceFixture();
    const backup = exportBackupZip(src.db, src.dir, ['conversations', 'memories', 'boards_apps']);
    const entries = readZipArchive(backup.buffer).map((entry) => ({
      path: entry.path,
      data: entry.data,
    }));

    const badGoal = rebuildZipSnapshot(entries, (snapshot) => {
      snapshot.memories.goals[0]!['id'] = '../..';
    });
    const goalTarget = targetDb();
    await expect(
      planAndRestoreBackup(
        goalTarget.db,
        goalTarget.dir,
        { format: 'zip', zipBuffer: badGoal },
        false,
      ),
    ).rejects.toThrow(/Backup Goal id "\.\.\/\.\." is invalid/);
    expect(goalTarget.db.prepare('SELECT COUNT(*) AS cnt FROM goals').get()).toEqual({ cnt: 0 });

    const badBoard = rebuildZipSnapshot(entries, (snapshot) => {
      snapshot.boards_apps.boards[0]!['id'] = '../../workspaces';
    });
    const boardTarget = targetDb();
    await expect(
      planAndRestoreBackup(
        boardTarget.db,
        boardTarget.dir,
        { format: 'zip', zipBuffer: badBoard },
        false,
      ),
    ).rejects.toThrow(/Backup App id "\.\.\/\.\.\/workspaces" is invalid/);
    expect(boardTarget.db.prepare('SELECT COUNT(*) AS cnt FROM boards').get()).toEqual({ cnt: 0 });

    const sentinel = join(src.dir, 'sentinel.txt');
    writeFileSync(sentinel, 'must-survive');
    expect(() =>
      deleteGoalWorkspaceResources(src.db, {
        goalIds: ['../..'],
        dataDir: src.dir,
        nowIso: NOW,
      }),
    ).toThrowError(/Invalid workspace owner id/);
    expect(existsSync(sentinel)).toBe(true);
  });

  it('rejects mismatched, non-canonical, and non-JSON app_kv spill payloads during restore', async () => {
    const src = sourceFixture();
    const backup = exportBackupZip(src.db, src.dir, ['conversations', 'memories', 'boards_apps']);
    const entries = readZipArchive(backup.buffer).map((entry) => ({
      path: entry.path,
      data: entry.data,
    }));
    const originalSnapshot = JSON.parse(
      entries.find((entry) => entry.path === 'snapshot.json')!.data.toString('utf8'),
    ) as MutableBackupSnapshot;
    const spillRow = originalSnapshot.boards_apps.app_kv!.find(
      (row) => row['key'] === 'telemetry',
    )!;
    const pointer = JSON.parse(String(spillRow['value_json'])) as {
      sha256: string;
      bytes: number;
    };

    const mismatched = rebuildZipSnapshot(entries, (snapshot) => {
      const row = snapshot.boards_apps.app_kv!.find((entry) => entry['key'] === 'telemetry')!;
      row['bytes'] = Number(row['bytes']) + 1;
    });
    const t1 = targetDb();
    await expect(
      planAndRestoreBackup(t1.db, t1.dir, { format: 'zip', zipBuffer: mismatched }, false),
    ).rejects.toThrow(/byte count does not match/i);

    const nonCanonical = rebuildZipSnapshot(entries, (snapshot) => {
      const row = snapshot.boards_apps.app_kv!.find((entry) => entry['key'] === 'telemetry')!;
      row['value_json'] =
        `{"\\u005f\\u005failora_app_kv_spill__":1,"sha256":"${pointer.sha256}","bytes":${pointer.bytes}}`;
    });
    const t2 = targetDb();
    await expect(
      planAndRestoreBackup(t2.db, t2.dir, { format: 'zip', zipBuffer: nonCanonical }, false),
    ).rejects.toThrow(/not canonical JSON/i);

    const badBlob = Buffer.from('not-json'.repeat(20 * 1024));
    const badSha = createHash('sha256').update(badBlob).digest('hex');
    const blobPath = `files/data/workspaces/board/brd_bak/blobs/${pointer.sha256}`;
    const malformedBlob = rebuildZipSnapshot(
      entries,
      (snapshot) => {
        const row = snapshot.boards_apps.app_kv!.find((entry) => entry['key'] === 'telemetry')!;
        row['value_json'] = makeAppKvSpillPointer(badSha, badBlob.byteLength);
        row['bytes'] = badBlob.byteLength;
      },
      (cloned) => {
        const index = cloned.findIndex((entry) => entry.path === blobPath);
        expect(index).toBeGreaterThanOrEqual(0);
        cloned[index] = {
          path: `files/data/workspaces/board/brd_bak/blobs/${badSha}`,
          data: badBlob,
        };
      },
    );
    const t3 = targetDb();
    await expect(
      planAndRestoreBackup(t3.db, t3.dir, { format: 'zip', zipBuffer: malformedBlob }, false),
    ).rejects.toThrow(/not valid JSON/i);
    expect(t3.db.prepare('SELECT COUNT(*) AS cnt FROM goals').get()).toEqual({ cnt: 0 });

    const nonSpillMismatch = rebuildZipSnapshot(entries, (snapshot) => {
      const row = snapshot.boards_apps.app_kv!.find((entry) => entry['key'] === 'counter')!;
      row['bytes'] = Number(row['bytes']) + 1;
    });
    const t4 = targetDb();
    await expect(
      planAndRestoreBackup(t4.db, t4.dir, { format: 'zip', zipBuffer: nonSpillMismatch }, false),
    ).rejects.toThrow(/byte count does not match/i);

    const oversizedNonSpillValue = JSON.stringify({ payload: 'x'.repeat(140 * 1024) });
    const oversizedNonSpill = rebuildZipSnapshot(entries, (snapshot) => {
      const row = snapshot.boards_apps.app_kv!.find((entry) => entry['key'] === 'counter')!;
      row['value_json'] = oversizedNonSpillValue;
      row['bytes'] = Buffer.byteLength(oversizedNonSpillValue, 'utf8');
    });
    const t5 = targetDb();
    await expect(
      planAndRestoreBackup(t5.db, t5.dir, { format: 'zip', zipBuffer: oversizedNonSpill }, false),
    ).rejects.toThrow(/above the spill threshold/i);
  });

  it('removes newly written CAS blobs when the restore transaction fails', async () => {
    const src = sourceFixture();
    const backup = exportBackupZip(src.db, src.dir, ['conversations', 'memories', 'boards_apps']);
    const target = targetDb();
    target.db.exec(
      `CREATE TRIGGER fail_restore_app_kv BEFORE INSERT ON app_kv
       WHEN NEW.key = 'counter'
       BEGIN SELECT RAISE(ABORT, 'forced restore failure'); END;`,
    );
    await expect(
      planAndRestoreBackup(
        target.db,
        target.dir,
        { format: 'zip', zipBuffer: backup.buffer },
        false,
      ),
    ).rejects.toThrow(/forced restore failure|validation/i);
    const blobRow = src.db
      .prepare(
        "SELECT blob_sha256 FROM goal_files WHERE goal_id = 'gol_bak' AND path = 'docs/readme.md' AND rev = 2",
      )
      .get() as { blob_sha256: string };
    const targetBlob = join(target.dir, 'data', 'goals', 'gol_bak', 'blobs', blobRow.blob_sha256);
    expect(existsSync(targetBlob)).toBe(false);
    expect(target.db.prepare('SELECT COUNT(*) AS cnt FROM goals').get()).toEqual({ cnt: 0 });
  });

  it('restores nested Goal parent hierarchy over stale parents and rejects cyclic parent references', async () => {
    const src = sourceFixture();
    const backup = exportBackupZip(src.db, src.dir, ['conversations', 'memories', 'boards_apps']);
    const entries = readZipArchive(backup.buffer).map((entry) => ({
      path: entry.path,
      data: entry.data,
    }));
    const childRow = {
      id: 'gol_child_bak',
      kind: 'goal',
      parent_id: 'gol_bak',
      title: '子目标',
      subtitle: null,
      notes_md: null,
      status: 'active',
      thread_id: 'thread_main',
      created_at: NOW,
      updated_at: NOW,
      workspace_thread_id: null,
    };
    const nested = rebuildZipSnapshot(entries, (snapshot) => {
      snapshot.memories.goals.push(childRow);
    });
    const target = targetDb();
    target.db
      .prepare(
        `INSERT INTO goals (id, kind, parent_id, title, status, thread_id, created_at, updated_at)
         VALUES ('gol_bak', 'goal', NULL, '旧根', 'active', 'thread_main', ?, ?),
                ('gol_child_bak', 'goal', NULL, '旧子', 'active', 'thread_main', ?, ?)`,
      )
      .run(NOW, NOW, NOW, NOW);
    const restored = await planAndRestoreBackup(
      target.db,
      target.dir,
      { format: 'zip', zipBuffer: nested },
      false,
    );
    expect(restored.ok).toBe(true);
    expect(
      target.db.prepare("SELECT parent_id FROM goals WHERE id = 'gol_child_bak'").get(),
    ).toEqual({ parent_id: 'gol_bak' });

    const cyclic = rebuildZipSnapshot(entries, (snapshot) => {
      snapshot.memories.goals.push(childRow);
      const root = snapshot.memories.goals.find((row) => row['id'] === 'gol_bak')!;
      root['parent_id'] = 'gol_child_bak';
    });
    const cycleTarget = targetDb();
    await expect(
      planAndRestoreBackup(
        cycleTarget.db,
        cycleTarget.dir,
        { format: 'zip', zipBuffer: cyclic },
        false,
      ),
    ).rejects.toThrow(/cycle/i);
    expect(cycleTarget.db.prepare('SELECT COUNT(*) AS cnt FROM goals').get()).toEqual({ cnt: 0 });
  });

  it('round-trips oversized legacy board state left inline by migration 0040', async () => {
    const migrationsSource = join(process.cwd(), 'src/db/migrations');
    const temp = mkdtempSync(join(tmpdir(), 'ailora-phase4-legacy-bak-'));
    cleanups.push(() => rmSync(temp, { recursive: true, force: true }));
    const migrationsDir = join(temp, 'migrations');
    mkdirSync(migrationsDir, { recursive: true });
    const allMigrations = readdirSync(migrationsSource)
      .filter((name) => /^\d{4}_.+\.sql$/.test(name))
      .sort();
    for (const name of allMigrations) {
      if (
        name.startsWith('0040_') ||
        name.startsWith('0041_') ||
        name.startsWith('0042_') ||
        name.startsWith('0043_') ||
        name.startsWith('0044_') ||
        name.startsWith('0045_')
      ) {
        continue;
      }
      copyFileSync(join(migrationsSource, name), join(migrationsDir, name));
    }
    const sourceDb = openAiloraDatabase({ dbPath: ':memory:' });
    cleanups.push(() => sourceDb.close());
    runMigrations(sourceDb, migrationsDir);
    const huge = 'L'.repeat(530 * 1024);
    sourceDb
      .prepare(
        `INSERT INTO boards (
           id, slug, title, icon, kind, pinned_to_rail, sort_order, config_json, created_at, updated_at
         ) VALUES ('brd_legacy_big', 'legacy-big', '旧大状态应用', 'check', 'html_app', 1, 0, ?, ?, ?)`,
      )
      .run(JSON.stringify({ html: '<p>legacy</p>', state: { huge } }), NOW, NOW);
    copyFileSync(
      join(migrationsSource, '0040_goal_workspaces.sql'),
      join(migrationsDir, '0040_goal_workspaces.sql'),
    );
    runMigrations(sourceDb, migrationsDir);
    const inlineRow = sourceDb
      .prepare(
        "SELECT value_json, bytes FROM app_kv WHERE owner_kind = 'board' AND owner_id = 'brd_legacy_big' AND key = 'huge'",
      )
      .get() as { value_json: string; bytes: number };
    expect(inlineRow.bytes).toBeGreaterThan(128 * 1024);
    expect(inlineRow.value_json).not.toContain('__ailora_app_kv_spill__');
    const sourceDir = join(temp, 'source-data');
    mkdirSync(sourceDir, { recursive: true });

    const backup = exportBackupZip(sourceDb, sourceDir, ['boards_apps']);
    const exportedEntries = readZipArchive(backup.buffer);
    expect(
      exportedEntries.some(
        (entry) =>
          entry.path.startsWith('files/data/workspaces/board/brd_legacy_big/blobs/') &&
          entry.data.includes(huge),
      ),
    ).toBe(true);
    expect(
      (
        sourceDb
          .prepare(
            "SELECT value_json FROM app_kv WHERE owner_kind = 'board' AND owner_id = 'brd_legacy_big' AND key = 'huge'",
          )
          .get() as { value_json: string }
      ).value_json,
    ).toBe(inlineRow.value_json);

    const target = targetDb();
    const restored = await planAndRestoreBackup(
      target.db,
      target.dir,
      { format: 'zip', zipBuffer: backup.buffer },
      false,
    );
    expect(restored.ok).toBe(true);
    const restoredKv = getAppKv(target.db, target.dir, 'board', 'brd_legacy_big', 'huge');
    expect(restoredKv?.spilled).toBe(true);
    expect(restoredKv?.data_class).toBe('user_data');
    expect(restoredKv?.value).toBe(huge);
  });

  it('round-trips a valid board app_icon and drops invalid app_icon payloads during restore', async () => {
    const src = sourceFixture();
    const backup = exportBackupZip(src.db, src.dir, ['conversations', 'memories', 'boards_apps']);
    const entries = readZipArchive(backup.buffer).map((entry) => ({
      path: entry.path,
      data: entry.data,
    }));
    const validIcon = { glyph: 'scroll', tone: 'ochre', finish: 'paper' };
    const validZip = rebuildZipSnapshot(entries, (snapshot) => {
      const board = snapshot.boards_apps.boards.find((row) => row['id'] === 'brd_bak')!;
      board['config_json'] = JSON.stringify({
        html: '<p>bak</p>',
        custom_field: { keep: true },
        app_icon: validIcon,
      });
    });
    const target = targetDb();
    const restored = await planAndRestoreBackup(
      target.db,
      target.dir,
      { format: 'zip', zipBuffer: validZip },
      false,
    );
    expect(restored.ok).toBe(true);
    const row = target.db.prepare("SELECT config_json FROM boards WHERE id = 'brd_bak'").get() as {
      config_json: string;
    };
    expect(JSON.parse(row.config_json)).toMatchObject({
      html: '<p>bak</p>',
      custom_field: { keep: true },
      app_icon: validIcon,
    });

    const invalidZip = rebuildZipSnapshot(entries, (snapshot) => {
      const board = snapshot.boards_apps.boards.find((row) => row['id'] === 'brd_bak')!;
      board['config_json'] = JSON.stringify({
        html: '<p>bak</p>',
        custom_field: { keep: true },
        app_icon: { glyph: 'invalid_glyph', tone: 'neon', finish: 'paper' },
      });
    });
    const target2 = targetDb();
    const restored2 = await planAndRestoreBackup(
      target2.db,
      target2.dir,
      { format: 'zip', zipBuffer: invalidZip },
      false,
    );
    expect(restored2.ok).toBe(true);
    const row2 = target2.db
      .prepare("SELECT config_json FROM boards WHERE id = 'brd_bak'")
      .get() as { config_json: string };
    const cfg2 = JSON.parse(row2.config_json) as Record<string, unknown>;
    expect(cfg2).not.toHaveProperty('app_icon');
    expect(cfg2).toMatchObject({ html: '<p>bak</p>', custom_field: { keep: true } });
  });
});

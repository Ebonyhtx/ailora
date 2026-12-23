import { createHash } from 'node:crypto';
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  symlinkSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { MockLanguageModelV4, simulateReadableStream } from 'ai/test';
import { afterEach, describe, expect, it } from 'vitest';
import { ApprovalGate } from '../approval/index.js';
import { storeBundleDirectory } from '../config/bundle-static.js';
import { createZipArchive, readZipArchive } from '../config/zip.js';
import {
  applySingleFileLibraryChange,
  buildManagedWorkspaceReadme,
  buildSearchFtsQuery,
  flushSearchIndex,
  getGoalWorkspaceManagedReadme,
  listLibraryItemRevisions,
  openAiloraDatabase,
  purgeLibraryRevisionFiles,
  readGoalWorkspaceFile,
  readLibraryRevisionContent,
  readSafeRevisionFile,
  rebuildSearchIndex,
  rollbackGoalWorkspace,
  runMigrations,
  withImmediateTx,
} from '../db/index.js';
import { exportBackupZip, planAndRestoreBackup } from '../interaction/backup.js';
import {
  AuthAndPairingService,
  MainTurnRouter,
  RealtimeWsHub,
  createInteractionApp,
} from '../interaction/index.js';
import { createInteractionAgentTools } from '../interaction/tools.js';
import { ModelGateway } from '../llm/index.js';
import {
  RunStore,
  RunWorker,
  createSqliteFallbackDeskBridge,
  findOrCreateWatchGoal,
} from '../orchestrator/index.js';
import {
  AttentionGate,
  IdentityAndMarkdownProjector,
  MemorySteward,
  runNightlyHousekeeping,
} from '../steward/index.js';
import { SealedVault, SecretRedactor } from '../vault/index.js';

const NOW = '2026-12-23T10:00:00.000Z';
const sourceMigrationsDir = fileURLToPath(new URL('../db/migrations', import.meta.url));

const cleanups: Array<() => void> = [];
afterEach(() => {
  for (const fn of cleanups.splice(0).reverse()) fn();
});

function createRouteServer() {
  const dir = mkdtempSync(join(tmpdir(), 'ailora-lt-fs-'));
  const db = openAiloraDatabase({ dbPath: ':memory:' });
  runMigrations(db);
  const vault = new SealedVault(join(dir, 'vault.enc'), new SecretRedactor());
  vault.create('long-term-filesystem-test-master-key');
  const gateway = new ModelGateway({
    db,
    vault,
    catalog: {
      balanced: [
        {
          provider: 'openai',
          modelId: 'mock-chat',
          credentialHandle: 'cred://openai',
          inputCostPer1M: 0.5,
          outputCostPer1M: 1.0,
        },
      ],
    },
    resolveLanguageModel: () =>
      new MockLanguageModelV4({
        doGenerate: async () => ({
          content: [{ type: 'text', text: '[]' }],
          finishReason: { unified: 'stop', raw: 'stop' },
          usage: {
            inputTokens: { total: 10, noCache: 10, cacheRead: 0, cacheWrite: 0 },
            outputTokens: { total: 2, text: 2, reasoning: 0 },
          },
          warnings: [],
        }),
        doStream: async () => ({
          stream: simulateReadableStream({
            chunks: [
              { type: 'text-start', id: 'm1' },
              {
                type: 'text-delta',
                id: 'm1',
                delta: '{"action_claims":[],"reply_text":"ok"}',
              },
              { type: 'text-end', id: 'm1' },
              {
                type: 'finish',
                finishReason: { unified: 'stop', raw: 'stop' },
                usage: {
                  inputTokens: { total: 10, noCache: 10, cacheRead: 0, cacheWrite: 0 },
                  outputTokens: { total: 2, text: 2, reasoning: 0 },
                },
              },
            ],
          }),
        }),
      }),
  });
  const approvalGate = new ApprovalGate(db);
  const runStore = new RunStore(db);
  const steward = new MemorySteward(db, gateway);
  const projector = new IdentityAndMarkdownProjector(db, steward);
  const attentionGate = new AttentionGate(db);
  projector.syncIdentityDocs();
  const auth = new AuthAndPairingService(db);
  const wsHub = new RealtimeWsHub(db);
  const router = new MainTurnRouter(db, runStore, steward, gateway, wsHub);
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
  });
  const creds = auth.issueDeviceCredentials({ name: 'Long-term FS Test', platform: 'cli' });
  const headers = {
    authorization: `Bearer ${creds.deviceToken}`,
    'content-type': 'application/json',
  };
  const cleanup = () => {
    vault.lock();
    db.close();
    rmSync(dir, { recursive: true, force: true });
  };
  cleanups.push(cleanup);
  return { dir, db, app, headers };
}

function sha256(value: string | Buffer): string {
  return createHash('sha256').update(value).digest('hex');
}

async function uploadText(
  server: ReturnType<typeof createRouteServer>,
  input: { readonly title: string; readonly mime?: string; readonly text: string },
): Promise<{ readonly id: string }> {
  const res = await server.app.request('/api/library/upload', {
    method: 'POST',
    headers: server.headers,
    body: JSON.stringify({
      title: input.title,
      mime_type: input.mime ?? 'text/markdown',
      content_text: input.text,
    }),
  });
  expect(res.status).toBe(201);
  return (await res.json()) as { id: string };
}

async function addGoal(
  server: ReturnType<typeof createRouteServer>,
  input: { readonly title: string; readonly subtitle?: string },
): Promise<{ readonly id: string }> {
  const res = await server.app.request('/api/goals', {
    method: 'POST',
    headers: server.headers,
    body: JSON.stringify({
      title: input.title,
      ...(input.subtitle !== undefined ? { subtitle: input.subtitle } : {}),
    }),
  });
  expect(res.status).toBe(201);
  return (await res.json()) as { id: string };
}

async function commitWorkspace(
  server: ReturnType<typeof createRouteServer>,
  goalId: string,
  baseRev: number,
  changes: Array<{ readonly path: string; readonly content: string }>,
): Promise<{ readonly rev: number }> {
  const res = await server.app.request(`/api/goals/${goalId}/workspace/commit`, {
    method: 'POST',
    headers: server.headers,
    body: JSON.stringify({
      base_rev: baseRev,
      changes,
    }),
  });
  expect(res.status).toBe(200);
  const body = (await res.json()) as {
    head_rev?: number;
    revision?: { rev?: number };
  };
  return { rev: body.head_rev ?? body.revision?.rev ?? baseRev + 1 };
}

function insertLibraryRow(
  server: ReturnType<typeof createRouteServer>,
  input: {
    readonly id: string;
    readonly title: string;
    readonly mimeType: string;
    readonly artifactKind?: string;
    readonly surface?: 'micro_card' | 'app_bundle';
    readonly bytes: Buffer;
    readonly storagePath: string;
  },
): void {
  const abs = join(server.dir, input.storagePath);
  mkdirSync(join(abs, '..'), { recursive: true });
  writeFileSync(abs, input.bytes);
  server.db
    .prepare(
      `INSERT INTO library_items
         (id, title, artifact_kind, mime_type, content_hash, storage_path, bytes,
          tags_json, presentation_surface, bundle_manifest_json, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, '[]', ?, '{}', ?)`,
    )
    .run(
      input.id,
      input.title,
      input.artifactKind ?? 'file',
      input.mimeType,
      sha256(input.bytes),
      input.storagePath,
      input.bytes.byteLength,
      input.surface ?? 'micro_card',
      NOW,
    );
}

describe('ADR-0079 A3-1 Collection single-file revisions', () => {
  it('records deterministic human summaries, skips unchanged content, restores as a new revision, and validates input', async () => {
    const s = createRouteServer();
    const item = await uploadText(s, {
      title: '读书记.md',
      text: '# 第一节\n初稿内容',
    });

    const firstListRes = await s.app.request(`/api/library/${item.id}/revisions`, {
      headers: s.headers,
    });
    expect(firstListRes.status).toBe(200);
    const firstList = (await firstListRes.json()) as {
      revisions: Array<{
        rev: number;
        title: string;
        human_summary: string;
        summary: { kind: string; excerpt_after: string };
      }>;
      count: number;
      latest_rev: number;
    };
    expect(firstList.count).toBe(1);
    expect(firstList.latest_rev).toBe(1);
    expect(firstList.revisions[0]?.rev).toBe(1);
    expect(firstList.revisions[0]?.summary.kind).toBe('created');
    expect(firstList.revisions[0]?.human_summary).toContain('新建');
    expect(firstList.revisions[0]?.summary.excerpt_after).toContain('初稿内容');
    expect(JSON.stringify(firstList)).not.toContain('storage_path');

    const putRes = await s.app.request(`/api/library/${item.id}`, {
      method: 'PUT',
      headers: s.headers,
      body: JSON.stringify({
        title: '读书记（修订）.md',
        content_text: '# 第一节\n修订后内容\n新增一行',
      }),
    });
    expect(putRes.status).toBe(200);

    const secondList = (await (
      await s.app.request(`/api/library/${item.id}/revisions`, { headers: s.headers })
    ).json()) as {
      revisions: Array<{
        rev: number;
        title: string;
        bytes: number;
        summary: {
          kind: string;
          title_changed: boolean;
          added_lines: number;
          removed_lines: number;
          added_chars: number;
          removed_chars: number;
          title_before: string | null;
          title_after: string;
        };
        human_summary: string;
      }>;
      count: number;
    };
    expect(secondList.count).toBe(2);
    expect(secondList.revisions[0]?.rev).toBe(2);
    expect(secondList.revisions[0]?.summary.kind).toBe('updated');
    expect(secondList.revisions[0]?.summary.title_changed).toBe(true);
    expect(secondList.revisions[0]?.summary.title_before).toBe('读书记.md');
    expect(secondList.revisions[0]?.summary.title_after).toBe('读书记（修订）.md');
    expect(secondList.revisions[0]?.summary.added_lines).toBeGreaterThan(0);
    expect(secondList.revisions[0]?.human_summary).toContain('标题由');
    expect(secondList.revisions[0]?.human_summary).toContain('增加');

    const detailRes = await s.app.request(`/api/library/${item.id}/revisions/1`, {
      headers: s.headers,
    });
    expect(detailRes.status).toBe(200);
    const detail = (await detailRes.json()) as {
      revision: { rev: number; content_text: string };
    };
    expect(detail.revision.content_text).toBe('# 第一节\n初稿内容');

    const restoreRes = await s.app.request(`/api/library/${item.id}/revisions/1/restore`, {
      method: 'POST',
      headers: s.headers,
      body: '{}',
    });
    expect(restoreRes.status).toBe(200);
    const restored = (await restoreRes.json()) as {
      changed: boolean;
      unchanged: boolean;
      revision: { rev: number; summary: { kind: string; restored_from_rev?: number } };
      revision_count: number;
      item: { title: string };
    };
    expect(restored.changed).toBe(true);
    expect(restored.unchanged).toBe(false);
    expect(restored.revision_count).toBe(3);
    expect(restored.revision.rev).toBe(3);
    expect(restored.revision.summary.kind).toBe('restored');
    expect(restored.revision.summary.restored_from_rev).toBe(1);
    expect(restored.item.title).toBe('读书记.md');

    const rawAfterRestore = await s.app.request(`/api/library/${item.id}/raw`, {
      headers: s.headers,
    });
    expect(await rawAfterRestore.text()).toBe('# 第一节\n初稿内容');

    // Restoring the already-current content again is a no-op (no duplicate version).
    const noopRestore = await s.app.request(`/api/library/${item.id}/revisions/1/restore`, {
      method: 'POST',
      headers: s.headers,
      body: '{}',
    });
    expect(noopRestore.status).toBe(200);
    const noop = (await noopRestore.json()) as { changed: boolean; unchanged: boolean };
    expect(noop.changed).toBe(false);
    expect(noop.unchanged).toBe(true);

    // Same content hash with a title-only change never manufactures a duplicate revision.
    const samePut = await s.app.request(`/api/library/${item.id}`, {
      method: 'PUT',
      headers: s.headers,
      body: JSON.stringify({
        title: '读书记.md',
        content_text: '# 第一节\n初稿内容',
      }),
    });
    expect(samePut.status).toBe(200);
    const titleOnly = await s.app.request(`/api/library/${item.id}`, {
      method: 'PUT',
      headers: s.headers,
      body: JSON.stringify({ title: '只改标题.md' }),
    });
    expect(titleOnly.status).toBe(200);
    const afterNoops = (await (
      await s.app.request(`/api/library/${item.id}/revisions`, { headers: s.headers })
    ).json()) as { count: number; revisions: Array<{ rev: number }> };
    expect(afterNoops.count).toBe(3);
    expect(afterNoops.revisions.map((r) => r.rev)).toEqual([3, 2, 1]);

    // Strict validation: invalid revision numbers/ids, extra restore fields, and app bundles.
    expect(
      (
        await s.app.request(`/api/library/${item.id}/revisions/0`, {
          headers: s.headers,
        })
      ).status,
    ).toBe(400);
    expect(
      (
        await s.app.request(`/api/library/${item.id}/revisions/abc`, {
          headers: s.headers,
        })
      ).status,
    ).toBe(400);
    expect(
      (
        await s.app.request(`/api/library/${item.id}/revisions/1/restore`, {
          method: 'POST',
          headers: s.headers,
          body: JSON.stringify({ extra: true }),
        })
      ).status,
    ).toBe(400);
    expect(
      (
        await s.app.request('/api/library/bad%5Cid/revisions', {
          headers: s.headers,
        })
      ).status,
    ).toBe(400);

    insertLibraryRow(s, {
      id: 'lib_bundle_rev',
      title: '应用包',
      mimeType: 'text/html',
      artifactKind: 'html_preview',
      surface: 'app_bundle',
      bytes: Buffer.from('bundle'),
      storagePath: 'bundles/lib_bundle_rev/index.html',
    });
    expect(
      (
        await s.app.request('/api/library/lib_bundle_rev/revisions', {
          headers: s.headers,
        })
      ).status,
    ).toBe(409);

    // Corrupted/missing snapshot files fail honestly instead of returning wrong content.
    const revisionRow = s.db
      .prepare('SELECT storage_path FROM library_item_revisions WHERE item_id = ? AND rev = 2')
      .get(item.id) as { storage_path: string };
    const snapshotAbs = join(s.dir, revisionRow.storage_path);
    writeFileSync(snapshotAbs, 'tampered');
    expect(
      (
        await s.app.request(`/api/library/${item.id}/revisions/2`, {
          headers: s.headers,
        })
      ).status,
    ).toBe(409);
    expect(
      (
        await s.app.request(`/api/library/${item.id}/revisions/2/restore`, {
          method: 'POST',
          headers: s.headers,
          body: '{}',
        })
      ).status,
    ).toBe(409);
  });

  it('rolls back snapshot metadata, snapshot files, and main content atomically when a transaction fails', async () => {
    const s = createRouteServer();
    const item = await uploadText(s, { title: '原子性.md', text: '原始正文' });
    const before = s.db
      .prepare('SELECT title, bytes, content_hash FROM library_items WHERE id = ?')
      .get(item.id) as { title: string; bytes: number; content_hash: string };

    expect(() => {
      withImmediateTx(s.db, () => {
        applySingleFileLibraryChange({
          db: s.db,
          dataDir: s.dir,
          itemId: item.id,
          title: '原子性.md',
          bytes: Buffer.from('未提交的新正文', 'utf8'),
          nowIso: NOW,
          kind: 'updated',
        });
        throw new Error('simulated transaction failure');
      });
    }).toThrow('simulated transaction failure');

    const after = s.db
      .prepare('SELECT title, bytes, content_hash FROM library_items WHERE id = ?')
      .get(item.id) as { title: string; bytes: number; content_hash: string };
    expect(after).toEqual(before);
    const raw = await s.app.request(`/api/library/${item.id}/raw`, { headers: s.headers });
    expect(await raw.text()).toBe('原始正文');
    const revisions = s.db
      .prepare('SELECT COUNT(*) AS cnt FROM library_item_revisions WHERE item_id = ?')
      .get(item.id) as { cnt: number };
    expect(revisions.cnt).toBe(1);
    const itemDir = join(s.dir, 'library-revisions', sha256(item.id));
    expect(readdirSync(itemDir)).toHaveLength(1);
  });

  it('preserves history through trash/restore and purges snapshot files on permanent delete, trash empty, and Day-0 reset', async () => {
    const s = createRouteServer();
    const item = await uploadText(s, { title: '保留历史.md', text: '第一版内容' });
    await s.app.request(`/api/library/${item.id}`, {
      method: 'PUT',
      headers: s.headers,
      body: JSON.stringify({ content_text: '第二版内容' }),
    });
    const itemDir = join(s.dir, 'library-revisions', sha256(item.id));
    expect(existsSync(itemDir)).toBe(true);

    const trashRes = await s.app.request(`/api/library/${item.id}`, {
      method: 'DELETE',
      headers: s.headers,
    });
    expect(trashRes.status).toBe(200);
    expect(existsSync(itemDir)).toBe(true);
    expect(
      (
        await s.app.request(`/api/library/${item.id}/revisions`, {
          headers: s.headers,
        })
      ).status,
    ).toBe(404);

    const restoreRes = await s.app.request(`/api/library/${item.id}/restore`, {
      method: 'POST',
      headers: s.headers,
      body: '{}',
    });
    expect(restoreRes.status).toBe(200);
    const restoredList = (await (
      await s.app.request(`/api/library/${item.id}/revisions`, { headers: s.headers })
    ).json()) as { count: number; revisions: Array<{ rev: number; summary: { kind: string } }> };
    expect(restoredList.count).toBe(2);
    expect(restoredList.revisions[0]?.summary.kind).toBe('updated');

    // Permanent deletion cascades metadata + removes the snapshot directory.
    await s.app.request(`/api/library/${item.id}`, { method: 'DELETE', headers: s.headers });
    const permanentRes = await s.app.request(`/api/library/${item.id}?permanent=true`, {
      method: 'DELETE',
      headers: s.headers,
    });
    expect(permanentRes.status).toBe(200);
    expect(existsSync(itemDir)).toBe(false);
    expect(
      (
        s.db
          .prepare('SELECT COUNT(*) AS cnt FROM library_item_revisions WHERE item_id = ?')
          .get(item.id) as { cnt: number }
      ).cnt,
    ).toBe(0);

    const trashItem = await uploadText(s, { title: '回收站清理.md', text: '将被清理' });
    const trashItemDir = join(s.dir, 'library-revisions', sha256(trashItem.id));
    expect(existsSync(trashItemDir)).toBe(true);
    await s.app.request(`/api/library/${trashItem.id}`, { method: 'DELETE', headers: s.headers });
    const emptyRes = await s.app.request('/api/library/trash/empty', {
      method: 'POST',
      headers: s.headers,
      body: '{}',
    });
    expect(emptyRes.status).toBe(200);
    expect(existsSync(trashItemDir)).toBe(false);

    const dayZeroItem = await uploadText(s, { title: '重置前.md', text: '重置前内容' });
    const dayZeroDir = join(s.dir, 'library-revisions', sha256(dayZeroItem.id));
    expect(existsSync(dayZeroDir)).toBe(true);
    const resetRes = await s.app.request('/api/system/reset', {
      method: 'POST',
      headers: s.headers,
      body: JSON.stringify({ confirm: 'RESET', keep_models: true, keep_vault: true }),
    });
    expect(resetRes.status).toBe(200);
    expect(existsSync(dayZeroDir)).toBe(false);
    expect(existsSync(join(s.dir, 'library-revisions'))).toBe(false);
    expect(
      (s.db.prepare('SELECT COUNT(*) AS cnt FROM library_item_revisions').get() as { cnt: number })
        .cnt,
    ).toBe(0);
    expect(
      (s.db.prepare('SELECT COUNT(*) AS cnt FROM library_search_fts').get() as { cnt: number }).cnt,
    ).toBe(0);
    expect(
      (s.db.prepare('SELECT COUNT(*) AS cnt FROM workspace_search_fts').get() as { cnt: number })
        .cnt,
    ).toBe(0);
  });

  it('includes revision snapshots in backup export/restore and fails honestly on missing or corrupted snapshots', async () => {
    const src = createRouteServer();
    const item = await uploadText(src, { title: '备份修订.md', text: '备份第一版' });
    await src.app.request(`/api/library/${item.id}`, {
      method: 'PUT',
      headers: src.headers,
      body: JSON.stringify({ content_text: '备份第二版' }),
    });
    const goal = await addGoal(src, { title: '备份工作区', subtitle: '测试目录自述' });

    const backup = exportBackupZip(src.db, src.dir, ['library_files', 'memories']);
    const entries = readZipArchive(backup.buffer);
    expect(entries.some((entry) => entry.path.startsWith('files/library-revisions/'))).toBe(true);
    const snapshot = JSON.parse(
      entries.find((entry) => entry.path === 'snapshot.json')!.data.toString('utf8'),
    ) as {
      library_files: { library_item_revisions: Array<Record<string, unknown>> };
      memories: { goal_workspace_readme: Array<Record<string, unknown>> };
    };
    expect(snapshot.library_files.library_item_revisions).toHaveLength(2);
    expect(snapshot.memories.goal_workspace_readme.some((row) => row['goal_id'] === goal.id)).toBe(
      true,
    );

    const targetDir = mkdtempSync(join(tmpdir(), 'ailora-lt-fs-target-'));
    const targetDb = openAiloraDatabase({ dbPath: ':memory:' });
    cleanups.push(() => {
      targetDb.close();
      rmSync(targetDir, { recursive: true, force: true });
    });
    runMigrations(targetDb);
    const restored = await planAndRestoreBackup(
      targetDb,
      targetDir,
      { format: 'zip', zipBuffer: backup.buffer },
      false,
    );
    expect(restored.ok).toBe(true);
    const rev1 = readLibraryRevisionContent(targetDb, targetDir, item.id, 1);
    const rev2 = readLibraryRevisionContent(targetDb, targetDir, item.id, 2);
    expect(rev1.text).toBe('备份第一版');
    expect(rev2.text).toBe('备份第二版');
    const restoredReadme = getGoalWorkspaceManagedReadme(targetDb, goal.id);
    expect(restoredReadme?.path).toBe('AILORA_README.md');
    expect(restoredReadme?.content_md).toContain('备份工作区');
    expect(restoredReadme?.bytes).toBeLessThanOrEqual(1800);

    // Missing snapshot on disk makes export fail loudly (not silently omit history).
    const rev2Path = join(
      src.dir,
      (
        src.db
          .prepare('SELECT storage_path FROM library_item_revisions WHERE item_id = ? AND rev = 2')
          .get(item.id) as { storage_path: string }
      ).storage_path,
    );
    const savedRev2 = readFileSync(rev2Path);
    rmSync(rev2Path);
    expect(() => exportBackupZip(src.db, src.dir, ['library_files'])).toThrow(
      /missing Collection revision snapshot/,
    );
    writeFileSync(rev2Path, savedRev2);

    // A backup archive missing a referenced revision snapshot is rejected during restore.
    const missingEntries = entries.filter(
      (entry, index) =>
        !(
          entry.path.startsWith('files/library-revisions/') &&
          index === entries.findIndex((e) => e.path.startsWith('files/library-revisions/'))
        ),
    );
    const missingDir = mkdtempSync(join(tmpdir(), 'ailora-lt-fs-target-missing-'));
    const missingDb = openAiloraDatabase({ dbPath: ':memory:' });
    cleanups.push(() => {
      missingDb.close();
      rmSync(missingDir, { recursive: true, force: true });
    });
    runMigrations(missingDb);
    await expect(
      planAndRestoreBackup(
        missingDb,
        missingDir,
        { format: 'zip', zipBuffer: createZipArchive(missingEntries) },
        false,
      ),
    ).rejects.toThrow(/missing Collection revision snapshot/);

    // Corrupted snapshot bytes in the archive are rejected during restore.
    const tamperedEntries = entries.map((entry) => ({
      path: entry.path,
      data: entry.path.startsWith('files/library-revisions/')
        ? Buffer.from('tampered-bytes')
        : Buffer.from(entry.data),
    }));
    const tamperedZip = createZipArchive(tamperedEntries);
    const target2Dir = mkdtempSync(join(tmpdir(), 'ailora-lt-fs-target2-'));
    const target2Db = openAiloraDatabase({ dbPath: ':memory:' });
    cleanups.push(() => {
      target2Db.close();
      rmSync(target2Dir, { recursive: true, force: true });
    });
    runMigrations(target2Db);
    await expect(
      planAndRestoreBackup(target2Db, target2Dir, { format: 'zip', zipBuffer: tamperedZip }, false),
    ).rejects.toThrow(/checksum\/size validation/);
  });
});

describe('ADR-0079 A3-2/A3-3 CJK document search, unified API, migration and Day-0', () => {
  it('indexes Collection docs and Goal workspace text, fixes mixed Han+Latin tokens, and returns labeled unified results', async () => {
    const s = createRouteServer();
    const doc = await uploadText(s, {
      title: '京都手记',
      text: '这里记录京都a路线和抹茶。',
    });
    const bodyOnly = await uploadText(s, {
      title: '长文笔记',
      text: '正文里藏着只属于正文的鲸鱼计划。',
    });
    const goal = await addGoal(s, { title: '京都a行程', subtitle: '长期旅行的资料' });
    const commit = await commitWorkspace(s, goal.id, 0, [
      { path: 'docs/京都a.md', content: '都a的路线和抹茶地图' },
    ]);
    expect(commit.rev).toBe(1);

    // Pending rows are flushed before the query; no manual flush call needed.
    const mixedRes = await s.app.request('/api/search?q=' + encodeURIComponent('都a'), {
      headers: s.headers,
    });
    expect(mixedRes.status).toBe(200);
    const mixed = (await mixedRes.json()) as {
      claims: unknown[];
      messages: unknown[];
      library_items: Array<{
        id: string;
        source: string;
        match_kind: string;
        snippet: string;
        open: { kind: string; item_id: string };
      }>;
      boards: unknown[];
      goals: unknown[];
      workspace_files: unknown[];
      workspace_documents: Array<{
        goal_id: string;
        goal_title: string;
        path: string;
        name: string;
        rev: number;
        source: string;
        match_kind: string;
        snippet: string;
        open: { kind: string; goal_id: string; path: string; rev: number };
      }>;
    };
    expect(Array.isArray(mixed.claims)).toBe(true);
    expect(Array.isArray(mixed.messages)).toBe(true);
    expect(Array.isArray(mixed.boards)).toBe(true);
    expect(Array.isArray(mixed.goals)).toBe(true);
    expect(Array.isArray(mixed.workspace_files)).toBe(true);
    const libHit = mixed.library_items.find((row) => row.id === doc.id);
    expect(libHit).toBeDefined();
    expect(libHit?.source).toBe('collection');
    expect(libHit?.match_kind).toBe('content');
    expect(libHit?.open).toEqual({ kind: 'collection_item', item_id: doc.id });
    expect(libHit?.snippet).toContain('都a');
    const wsHit = mixed.workspace_documents.find((row) => row.path === 'docs/京都a.md');
    expect(wsHit).toBeDefined();
    expect(wsHit?.goal_id).toBe(goal.id);
    expect(wsHit?.goal_title).toBe('京都a行程');
    expect(wsHit?.source).toBe('workspace');
    expect(wsHit?.match_kind).toBe('content');
    expect(wsHit?.rev).toBe(1);
    expect(wsHit?.snippet).toContain('都a');
    expect(wsHit?.open).toEqual({
      kind: 'workspace_file',
      goal_id: goal.id,
      path: 'docs/京都a.md',
      rev: 1,
    });

    // Body-only Chinese phrase matches Collection content and yields a bounded snippet.
    const bodyRes = await s.app.request('/api/search?q=' + encodeURIComponent('鲸鱼'), {
      headers: s.headers,
    });
    const bodyJson = (await bodyRes.json()) as {
      library_items: Array<{ id: string; match_kind: string; snippet: string }>;
    };
    const bodyHit = bodyJson.library_items.find((row) => row.id === bodyOnly.id);
    expect(bodyHit?.match_kind).toBe('content');
    expect(bodyHit?.snippet).toContain('鲸鱼');
    expect(bodyHit!.snippet.length).toBeLessThanOrEqual(170);

    // Managed workspace README is visible in workspace results and can be opened by locator.
    const readmeRes = await s.app.request('/api/search?q=' + encodeURIComponent('这份目录自述'), {
      headers: s.headers,
    });
    const readmeJson = (await readmeRes.json()) as {
      workspace_documents: Array<{
        goal_id: string;
        path: string;
        rev: number;
        open: Record<string, unknown>;
      }>;
    };
    const readmeHit = readmeJson.workspace_documents.find(
      (row) => row.goal_id === goal.id && row.path === 'AILORA_README.md',
    );
    expect(readmeHit).toBeDefined();
    expect(readmeHit?.open).toEqual({
      kind: 'workspace_file',
      goal_id: goal.id,
      path: 'AILORA_README.md',
      rev: 1,
    });

    // Hidden workspace threads never leak into message results.
    const ensureRes = await s.app.request(`/api/goals/${goal.id}/workspace/ensure`, {
      method: 'POST',
      headers: s.headers,
      body: '{}',
    });
    expect(ensureRes.status).toBe(200);
    const wsThread = (await ensureRes.json()) as { workspace_thread_id: string };
    s.db
      .prepare(
        `INSERT INTO messages (id, thread_id, role, content_json, created_at)
         VALUES ('msg_ws_hidden', ?, 'user', ?, ?)`,
      )
      .run(wsThread.workspace_thread_id, JSON.stringify({ text: '隐藏工作区里的独角兽暗号' }), NOW);
    const hiddenRes = await s.app.request('/api/search?q=' + encodeURIComponent('独角兽暗号'), {
      headers: s.headers,
    });
    const hiddenJson = (await hiddenRes.json()) as {
      messages: Array<{ id: string; thread_id: string }>;
    };
    expect(hiddenJson.messages.some((m) => m.id === 'msg_ws_hidden')).toBe(false);

    // Rollback updates the indexed head revision and removes the stale document.
    const rollbackRes = await s.app.request(`/api/goals/${goal.id}/workspace/rollback`, {
      method: 'POST',
      headers: s.headers,
      body: JSON.stringify({ rev: 0 }),
    });
    expect(rollbackRes.status).toBe(200);
    const afterRollback = (await (
      await s.app.request('/api/search?q=' + encodeURIComponent('路线和抹茶地图'), {
        headers: s.headers,
      })
    ).json()) as { workspace_documents: Array<{ path: string }> };
    expect(afterRollback.workspace_documents.some((row) => row.path === 'docs/京都a.md')).toBe(
      false,
    );
  });

  it('skips binary/oversized/app_bundle/sensitive workspace paths and bounds device search safely', async () => {
    const s = createRouteServer();
    const goal = await addGoal(s, { title: '敏感过滤', subtitle: '检查边界' });
    await commitWorkspace(s, goal.id, 0, [
      { path: 'docs/safe.md', content: '安全内容：琥珀麒麟在正文里。' },
      { path: 'Makefile', content: '扩展名嗅探：琥珀麒麟在构建脚本。' },
      { path: '.hidden/secret.md', content: '隐藏内容：紫电玄鸟。' },
      { path: 'secrets/token.txt', content: '敏感内容：冰川神鹿。' },
      { path: 'passwords.txt', content: '敏感内容：冰川神鹿。' },
      { path: 'keys/id_rsa', content: '敏感内容：冰川神鹿。' },
      { path: 'notes/pic.png', content: '二进制内容：沙漠凤凰。' },
      { path: 'notes/huge.txt', content: '超大内容：星空鲸落。' + 'a'.repeat(540 * 1024) },
    ]);

    insertLibraryRow(s, {
      id: 'lib_bundle_search',
      title: '应用说明包',
      mimeType: 'text/html',
      artifactKind: 'html_preview',
      surface: 'app_bundle',
      bytes: Buffer.from('应用内文字：火山貔貅'),
      storagePath: 'bundles/lib_bundle_search/index.html',
    });
    insertLibraryRow(s, {
      id: 'lib_binary_search',
      title: '图片附件',
      mimeType: 'image/png',
      artifactKind: 'media',
      bytes: Buffer.from('图片文字：深海鲲鹏'),
      storagePath: 'library/lib_binary_search.png',
    });
    insertLibraryRow(s, {
      id: 'lib_huge_search',
      title: '超大文本',
      mimeType: 'text/plain',
      artifactKind: 'file',
      bytes: Buffer.from('超大文本：天穹白泽' + 'b'.repeat(540 * 1024)),
      storagePath: 'library/lib_huge_search.txt',
    });

    for (const [query, forbidden] of [
      ['火山貔貅', 'lib_bundle_search'],
      ['深海鲲鹏', 'lib_binary_search'],
      ['天穹白泽', 'lib_huge_search'],
    ] as const) {
      const res = await s.app.request('/api/search?q=' + encodeURIComponent(query), {
        headers: s.headers,
      });
      const body = (await res.json()) as {
        library_items: Array<{ id: string }>;
        workspace_documents: Array<{ path: string }>;
      };
      expect(body.library_items.some((row) => row.id === forbidden)).toBe(false);
      expect(body.workspace_documents).toEqual([]);
    }

    for (const query of ['紫电玄鸟', '冰川神鹿', '沙漠凤凰', '星空鲸落']) {
      const res = await s.app.request('/api/search?q=' + encodeURIComponent(query), {
        headers: s.headers,
      });
      const body = (await res.json()) as {
        workspace_documents: Array<{ path: string }>;
      };
      expect(body.workspace_documents.some((row) => row.path !== 'AILORA_README.md')).toBe(false);
    }

    // Safe workspace file is searchable with path+snippet and no host path leak.
    const safeRes = await s.app.request('/api/search?q=' + encodeURIComponent('琥珀麒麟'), {
      headers: s.headers,
    });
    const safeBody = (await safeRes.json()) as {
      workspace_documents: Array<{ path: string; snippet: string }>;
    };
    expect(safeBody.workspace_documents.map((row) => row.path)).toContain('docs/safe.md');
    expect(safeBody.workspace_documents.map((row) => row.path)).toContain('Makefile');
    expect(
      safeBody.workspace_documents.find((row) => row.path === 'docs/safe.md')?.snippet,
    ).toContain('琥珀麒麟');

    // Device files: name-first + bounded content search, relative paths only.
    mkdirSync(join(s.dir, 'device-notes'), { recursive: true });
    writeFileSync(join(s.dir, 'device-notes', 'notes.txt'), '都a设备记录');
    writeFileSync(join(s.dir, 'device-notes', '京都a设备.txt'), '普通设备笔记');
    const deviceRes = await s.app.request('/api/search?q=' + encodeURIComponent('都a'), {
      headers: s.headers,
    });
    expect(deviceRes.status).toBe(200);
    const deviceBody = (await deviceRes.json()) as {
      workspace_files: Array<{
        path: string;
        name: string;
        source: string;
        match_kind: string;
        snippet: string;
      }>;
    };
    const noteHit = deviceBody.workspace_files.find((row) => row.name === 'notes.txt');
    expect(noteHit?.source).toBe('device');
    expect(noteHit?.match_kind).toBe('content');
    expect(noteHit?.path).toBe('/device-notes/notes.txt');
    expect(noteHit?.snippet).toContain('都a');
    expect(JSON.stringify(deviceBody)).not.toContain(s.dir);
    expect(JSON.stringify(deviceBody)).not.toContain(s.dir.replaceAll('\\', '/'));

    const nameRes = await s.app.request('/api/search?q=' + encodeURIComponent('京都a设备'), {
      headers: s.headers,
    });
    const nameBody = (await nameRes.json()) as {
      workspace_files: Array<{ path: string; match_kind: string }>;
    };
    expect(
      nameBody.workspace_files.some(
        (row) => row.path === '/device-notes/京都a设备.txt' && row.match_kind === 'name',
      ),
    ).toBe(true);
    // Snapshot files under library-revisions are never exposed as device files.
    expect(
      deviceBody.workspace_files.some((row) => row.path.startsWith('/library-revisions/')),
    ).toBe(false);

    const emptyRes = await s.app.request('/api/search?q=', { headers: s.headers });
    expect(emptyRes.status).toBe(200);
    expect(await emptyRes.json()).toEqual({
      claims: [],
      messages: [],
      library_items: [],
      boards: [],
      goals: [],
      workspace_files: [],
      workspace_documents: [],
    });
  });

  it('synchronizes library/workspace search projections across soft delete, restore, file delete, and save-to-collection', async () => {
    const s = createRouteServer();
    const doc = await uploadText(s, {
      title: '同步文档',
      text: '同步关键词：青鸾玉佩',
    });
    const search = async (query: string) =>
      (await (
        await s.app.request('/api/search?q=' + encodeURIComponent(query), {
          headers: s.headers,
        })
      ).json()) as {
        library_items: Array<{ id: string; source?: string }>;
        workspace_documents: Array<{ path: string; rev: number }>;
      };
    expect((await search('青鸾玉佩')).library_items.some((row) => row.id === doc.id)).toBe(true);

    await s.app.request(`/api/library/${doc.id}`, { method: 'DELETE', headers: s.headers });
    expect((await search('青鸾玉佩')).library_items.some((row) => row.id === doc.id)).toBe(false);
    await s.app.request(`/api/library/${doc.id}/restore`, {
      method: 'POST',
      headers: s.headers,
      body: '{}',
    });
    expect((await search('青鸾玉佩')).library_items.some((row) => row.id === doc.id)).toBe(true);

    const goal = await addGoal(s, { title: '同步工作区' });
    await commitWorkspace(s, goal.id, 0, [
      { path: 'docs/sync.md', content: '同步关键词：玄龟铜镜' },
      { path: 'docs/save.md', content: '保存关键词：白泽玉简' },
    ]);
    expect(
      (await search('玄龟铜镜')).workspace_documents.some((row) => row.path === 'docs/sync.md'),
    ).toBe(true);
    const deleteRes = await s.app.request(`/api/goals/${goal.id}/workspace/commit`, {
      method: 'POST',
      headers: s.headers,
      body: JSON.stringify({
        base_rev: 1,
        changes: [{ path: 'docs/sync.md', op: 'delete' }],
      }),
    });
    expect(deleteRes.status).toBe(200);
    expect(
      (await search('玄龟铜镜')).workspace_documents.some((row) => row.path === 'docs/sync.md'),
    ).toBe(false);

    const saveRes = await s.app.request(`/api/goals/${goal.id}/workspace/save-to-collection`, {
      method: 'POST',
      headers: s.headers,
      body: JSON.stringify({ path: 'docs/save.md', rev: 2 }),
    });
    expect(saveRes.status).toBe(201);
    const saved = (await saveRes.json()) as { id: string };
    const revisions = (await (
      await s.app.request(`/api/library/${saved.id}/revisions`, { headers: s.headers })
    ).json()) as { count: number; revisions: Array<{ rev: number; summary: { kind: string } }> };
    expect(revisions.count).toBe(1);
    expect(revisions.revisions[0]?.rev).toBe(1);
    expect(revisions.revisions[0]?.summary.kind).toBe('created');
    const savedSearch = await search('白泽玉简');
    expect(savedSearch.library_items.some((row) => row.id === saved.id)).toBe(true);
  });

  it('migrates 0043 to 0044/0045, backfills CJK document projections, and restores/rebuilds from backup', async () => {
    const root = mkdtempSync(join(tmpdir(), 'ailora-lt-fs-mig-'));
    cleanups.push(() => rmSync(root, { recursive: true, force: true }));
    const legacyMigrations = join(root, 'legacy-migrations');
    mkdirSync(legacyMigrations, { recursive: true });
    for (const name of readdirSync(sourceMigrationsDir).filter((n) => /^\d{4}_.+\.sql$/.test(n))) {
      if (Number.parseInt(name.slice(0, 4), 10) >= 44) continue;
      copyFileSync(join(sourceMigrationsDir, name), join(legacyMigrations, name));
    }
    const srcDir = join(root, 'src');
    mkdirSync(join(srcDir, 'library'), { recursive: true });
    const db = openAiloraDatabase({ dbPath: ':memory:' });
    cleanups.push(() => db.close());
    runMigrations(db, legacyMigrations);
    expect(
      (
        db.prepare("SELECT value FROM system_meta WHERE key = 'schema_version'").get() as {
          value: string;
        }
      ).value,
    ).toBe('0043');

    const legacyText = '旧库里的京都a笔记，包含都a行程。';
    writeFileSync(join(srcDir, 'library', 'legacy.md'), legacyText);
    db.prepare(
      `INSERT INTO library_items
         (id, title, artifact_kind, mime_type, content_hash, storage_path, bytes,
          tags_json, created_at)
       VALUES ('lib_legacy_doc', '旧收藏', 'markdown', 'text/markdown', ?, 'library/legacy.md', ?, '[]', ?)`,
    ).run(sha256(legacyText), Buffer.byteLength(legacyText), NOW);

    const wsText = '旧工作区正文：都a的京都a路线。';
    const wsBlobSha = sha256(wsText);
    mkdirSync(join(srcDir, 'data', 'goals', 'gol_legacy', 'blobs'), { recursive: true });
    writeFileSync(join(srcDir, 'data', 'goals', 'gol_legacy', 'blobs', wsBlobSha), wsText);
    db.prepare(
      `INSERT INTO goals (id, kind, parent_id, title, status, thread_id, created_at, updated_at)
       VALUES ('gol_legacy', 'goal', NULL, '旧目标', 'active', 'thread_main', ?, ?)`,
    ).run(NOW, NOW);
    db.prepare(
      `INSERT INTO goal_workspace_revisions (goal_id, rev, parent_rev, manifest_json, created_at)
       VALUES ('gol_legacy', 1, NULL, ?, ?)`,
    ).run(
      JSON.stringify({
        version: 1,
        files: [
          {
            path: 'notes/legacy.md',
            sha256: wsBlobSha,
            bytes: Buffer.byteLength(wsText),
          },
        ],
      }),
      NOW,
    );
    db.prepare(
      `INSERT INTO goal_files (goal_id, rev, path, blob_sha256, bytes, created_at)
       VALUES ('gol_legacy', 1, 'notes/legacy.md', ?, ?, ?)`,
    ).run(wsBlobSha, Buffer.byteLength(wsText), NOW);
    db.prepare(
      `INSERT INTO goal_workspaces (goal_id, head_rev, updated_at) VALUES ('gol_legacy', 1, ?)`,
    ).run(NOW);

    const applied = runMigrations(db);
    expect(applied.map((m) => m.version)).toEqual(expect.arrayContaining(['0044', '0045']));
    // Migrations queue documents; startup flush with dataDir drains them.
    flushSearchIndex(db, srcDir);
    expect(
      (
        db
          .prepare(
            "SELECT COUNT(*) AS cnt FROM search_index_pending WHERE entity_kind IN ('library_item','workspace_file')",
          )
          .get() as { cnt: number }
      ).cnt,
    ).toBe(0);
    expect(
      (
        db
          .prepare('SELECT COUNT(*) AS cnt FROM library_search_fts WHERE item_id = ?')
          .get('lib_legacy_doc') as { cnt: number }
      ).cnt,
    ).toBe(1);
    expect(
      (
        db
          .prepare('SELECT COUNT(*) AS cnt FROM workspace_search_fts WHERE goal_id = ?')
          .get('gol_legacy') as { cnt: number }
      ).cnt,
    ).toBe(1);

    const mixedQuery = `SELECT item_id FROM library_search_fts WHERE library_search_fts MATCH ?`;
    const ftsQuery = '({body_text} : "a") AND ({unigrams} : "都")';
    const libRows = db.prepare(mixedQuery).all(ftsQuery) as Array<{ item_id: string }>;
    expect(libRows.map((row) => row.item_id)).toContain('lib_legacy_doc');
    const wsRows = db
      .prepare(`SELECT goal_id FROM workspace_search_fts WHERE workspace_search_fts MATCH ?`)
      .all(ftsQuery) as Array<{ goal_id: string }>;
    expect(wsRows.map((row) => row.goal_id)).toContain('gol_legacy');

    // Backup restore rebuilds document projections and preserves the managed README state.
    const targetDir = join(root, 'target');
    mkdirSync(targetDir, { recursive: true });
    const targetDb = openAiloraDatabase({ dbPath: ':memory:' });
    cleanups.push(() => targetDb.close());
    runMigrations(targetDb);
    const backup = exportBackupZip(db, srcDir, ['library_files', 'memories']);
    const restored = await planAndRestoreBackup(
      targetDb,
      targetDir,
      { format: 'zip', zipBuffer: backup.buffer },
      false,
    );
    expect(restored.ok).toBe(true);
    expect(
      (
        targetDb
          .prepare('SELECT COUNT(*) AS cnt FROM library_search_fts WHERE item_id = ?')
          .get('lib_legacy_doc') as { cnt: number }
      ).cnt,
    ).toBe(1);
    expect(
      (
        targetDb
          .prepare('SELECT COUNT(*) AS cnt FROM workspace_search_fts WHERE goal_id = ?')
          .get('gol_legacy') as { cnt: number }
      ).cnt,
    ).toBe(2);
    const restoredPaths = (
      targetDb
        .prepare('SELECT path FROM workspace_search_fts WHERE goal_id = ? ORDER BY path ASC')
        .all('gol_legacy') as Array<{ path: string }>
    ).map((row) => row.path);
    expect(restoredPaths).toEqual(['AILORA_README.md', 'notes/legacy.md']);
    const restoredReadme = getGoalWorkspaceManagedReadme(targetDb, 'gol_legacy');
    expect(restoredReadme?.content_md).toContain('旧目标');
    expect(restoredReadme?.rev).toBe(1);

    // Full rebuild recovers both document projections from authoritative rows/blobs.
    targetDb.exec('DELETE FROM library_search_fts; DELETE FROM workspace_search_fts;');
    rebuildSearchIndex(targetDb, targetDir);
    expect(
      (
        targetDb
          .prepare('SELECT COUNT(*) AS cnt FROM library_search_fts WHERE item_id = ?')
          .get('lib_legacy_doc') as { cnt: number }
      ).cnt,
    ).toBe(1);
    expect(
      (
        targetDb
          .prepare('SELECT COUNT(*) AS cnt FROM workspace_search_fts WHERE goal_id = ?')
          .get('gol_legacy') as { cnt: number }
      ).cnt,
    ).toBe(2);
  });
});

describe('ADR-0079 A3-4 managed Goal workspace README', () => {
  it('auto-generates and updates a bounded deterministic README without overwriting user files or adding revisions', async () => {
    const s = createRouteServer();
    const fakeHome = ['', 'home', 'alice', 'private'].join('/');
    const fakeWindows = `${'C'}:${String.fromCharCode(92)}Users${String.fromCharCode(92)}alice${String.fromCharCode(92)}secret`;
    const fakeWindowsPrefix = `${'C'}:${String.fromCharCode(92)}Users`;
    const goal = await addGoal(s, {
      title: `京都旅行 ${fakeHome}`,
      subtitle: `整理 ${fakeWindows} 中的资料`,
    });
    const initial = getGoalWorkspaceManagedReadme(s.db, goal.id);
    expect(initial).not.toBeNull();
    expect(initial?.path).toBe('AILORA_README.md');
    expect(initial?.bytes).toBeLessThanOrEqual(1800);
    expect(initial?.content_md).toContain('<!-- ailora:managed-workspace-readme v1 -->');
    expect(initial?.content_md).toContain('京都旅行');
    expect(initial?.content_md).not.toContain(fakeHome);
    expect(initial?.content_md).not.toContain(fakeWindowsPrefix);

    const firstCommit = await commitWorkspace(s, goal.id, 0, [
      { path: 'README.md', content: '# 我手写的说明\n请不要覆盖。' },
      { path: 'notes/plan.md', content: '计划正文' },
      { path: '.env', content: 'SECRET=token' },
      { path: 'secrets/api.txt', content: 'credential' },
      { path: 'passwords.txt', content: 'credential' },
      { path: 'keys/id_rsa', content: 'credential' },
    ]);
    const afterCommit = getGoalWorkspaceManagedReadme(s.db, goal.id);
    expect(afterCommit?.rev).toBe(firstCommit.rev);
    expect(afterCommit?.content_md).toContain('notes/plan.md');
    expect(afterCommit?.content_md).toContain('README.md');
    expect(afterCommit?.content_md).not.toContain('.env');
    expect(afterCommit?.content_md).not.toContain('secrets/');
    expect(afterCommit?.content_md).not.toContain('passwords.txt');
    expect(afterCommit?.content_md).not.toContain('id_rsa');
    expect(afterCommit?.content_md).not.toContain('SECRET=token');
    expect(afterCommit?.bytes).toBeLessThanOrEqual(1800);

    // Absolute host paths (POSIX, UNC) and sensitive directories are sanitized/filtered.
    const fakeUnc = `${String.fromCharCode(92, 92)}server${String.fromCharCode(92)}share${String.fromCharCode(92)}x`;
    const sanitized = buildManagedWorkspaceReadme({
      title: '目录自述',
      subtitle: `查看 /etc/passwd、/tmp/x、/var/log/x 与 ${fakeUnc}`,
      files: [],
    });
    expect(sanitized.content_md).not.toContain('/etc');
    expect(sanitized.content_md).not.toContain('/tmp');
    expect(sanitized.content_md).not.toContain('/var');
    expect(sanitized.content_md).not.toContain('server');
    // Managed README maintenance never creates extra workspace commits.
    const revCountAfterCommit = (
      s.db
        .prepare('SELECT COUNT(*) AS cnt FROM goal_workspace_revisions WHERE goal_id = ?')
        .get(goal.id) as { cnt: number }
    ).cnt;
    expect(revCountAfterCommit).toBe(1);

    // User README.md is preserved verbatim through file API and snapshot listing.
    const snapshotRes = await s.app.request(`/api/goals/${goal.id}/workspace`, {
      headers: s.headers,
    });
    expect(snapshotRes.status).toBe(200);
    const snapshot = (await snapshotRes.json()) as {
      head_rev: number;
      managed_readme: { path: string; rev: number; content_md: string } | null;
      files: Array<{ path: string; managed?: boolean }>;
    };
    expect(snapshot.managed_readme?.path).toBe('AILORA_README.md');
    expect(snapshot.managed_readme?.rev).toBe(1);
    expect(snapshot.files.some((f) => f.path === 'README.md')).toBe(true);
    expect(snapshot.files.some((f) => f.path === 'AILORA_README.md' && f.managed === true)).toBe(
      true,
    );
    const userReadme = await s.app.request(
      `/api/goals/${goal.id}/workspace/file?path=${encodeURIComponent('README.md')}`,
      { headers: s.headers },
    );
    expect(await userReadme.text()).toBe('# 我手写的说明\n请不要覆盖。');
    const managedReadme = await s.app.request(
      `/api/goals/${goal.id}/workspace/file?path=${encodeURIComponent('AILORA_README.md')}`,
      { headers: s.headers },
    );
    expect(await managedReadme.text()).toContain('这份目录自述由 Ailora');

    // If the user actually creates a file at the managed path, it wins and the managed row is removed.
    const secondCommit = await commitWorkspace(s, goal.id, 1, [
      { path: 'AILORA_README.md', content: '# 用户自己写的同名文件' },
    ]);
    expect(getGoalWorkspaceManagedReadme(s.db, goal.id)).toBeNull();
    const realFile = readGoalWorkspaceFile(s.db, s.dir, {
      goalId: goal.id,
      path: 'AILORA_README.md',
    });
    expect(realFile.data.toString('utf8')).toBe('# 用户自己写的同名文件');
    expect(realFile.rev).toBe(secondCommit.rev);

    // Rollback restores the previous head and regenerates the managed README deterministically.
    const rollback = rollbackGoalWorkspace(s.db, { goalId: goal.id, rev: 1, nowIso: NOW });
    expect(rollback.head_rev).toBe(1);
    const afterRollback = getGoalWorkspaceManagedReadme(s.db, goal.id);
    expect(afterRollback?.rev).toBe(1);
    expect(afterRollback?.content_md).toContain('notes/plan.md');
    expect(
      s.db
        .prepare('SELECT COUNT(*) AS cnt FROM goal_workspace_revisions WHERE goal_id = ?')
        .get(goal.id),
    ).toEqual({ cnt: 2 });

    // Goal title patch refreshes the self-description without a commit.
    const patchRes = await s.app.request(`/api/goals/${goal.id}`, {
      method: 'PATCH',
      headers: s.headers,
      body: JSON.stringify({ title: '京都秋季行程', subtitle: '更新后的用途' }),
    });
    expect(patchRes.status).toBe(200);
    const afterPatch = getGoalWorkspaceManagedReadme(s.db, goal.id);
    expect(afterPatch?.content_md).toContain('京都秋季行程');
    expect(afterPatch?.content_md).toContain('更新后的用途');
    expect(
      s.db
        .prepare('SELECT COUNT(*) AS cnt FROM goal_workspace_revisions WHERE goal_id = ?')
        .get(goal.id),
    ).toEqual({ cnt: 2 });

    // Many long paths still stay within the byte cap and omit sensitive/absolute data.
    const boundedGoal = await addGoal(s, { title: '体积上限目标' });
    const longPaths = Array.from({ length: 60 }, (_, index) => ({
      path: `folder-${index}/很长的文件名-${'超'.repeat(20)}-${index}.md`,
      content: `内容 ${index}`,
    }));
    await commitWorkspace(s, boundedGoal.id, 0, longPaths);
    const bounded = getGoalWorkspaceManagedReadme(s.db, boundedGoal.id);
    expect(bounded).not.toBeNull();
    expect(bounded!.bytes).toBeLessThanOrEqual(1800);
    expect(bounded!.content_md).toContain('未列出');
    expect(bounded!.content_md).not.toContain(s.dir);
  });

  it('keeps README consistent through backup restore, regenerates missing rows from old backups, and clears on Day-0', async () => {
    const src = createRouteServer();
    const goal = await addGoal(src, { title: '备份里的工作区', subtitle: '目录说明' });
    await commitWorkspace(src, goal.id, 0, [{ path: 'notes/todo.md', content: '待办' }]);
    const readmeOnlyGoal = await addGoal(src, { title: '仅自述目标', subtitle: '轻量用途' });
    const backup = exportBackupZip(src.db, src.dir, ['conversations', 'memories']);
    const entries = readZipArchive(backup.buffer);

    const targetDir = mkdtempSync(join(tmpdir(), 'ailora-lt-fs-readme-target-'));
    const targetDb = openAiloraDatabase({ dbPath: ':memory:' });
    cleanups.push(() => {
      targetDb.close();
      rmSync(targetDir, { recursive: true, force: true });
    });
    runMigrations(targetDb);
    const restored = await planAndRestoreBackup(
      targetDb,
      targetDir,
      { format: 'zip', zipBuffer: backup.buffer },
      false,
    );
    expect(restored.ok).toBe(true);
    const restoredReadme = getGoalWorkspaceManagedReadme(targetDb, goal.id);
    expect(restoredReadme?.content_md).toContain('notes/todo.md');
    expect(restoredReadme?.rev).toBe(1);
    // A Goal created without any workspace revision still gets its README in the rebuilt FTS index.
    expect(getGoalWorkspaceManagedReadme(targetDb, readmeOnlyGoal.id)?.content_md).toContain(
      '仅自述目标',
    );
    const readmeOnlyQuery = buildSearchFtsQuery('仅自述目标');
    expect(readmeOnlyQuery).toBeTruthy();
    const readmeOnlyHits = targetDb
      .prepare('SELECT goal_id FROM workspace_search_fts WHERE workspace_search_fts MATCH ?')
      .all(readmeOnlyQuery!) as Array<{ goal_id: string }>;
    expect(readmeOnlyHits.some((row) => row.goal_id === readmeOnlyGoal.id)).toBe(true);

    // Simulate an older backup without `goal_workspace_readme`: restore regenerates it.
    const snapshotEntry = entries.find((entry) => entry.path === 'snapshot.json')!;
    const snapshot = JSON.parse(snapshotEntry.data.toString('utf8')) as {
      memories: Record<string, unknown>;
    };
    delete snapshot.memories['goal_workspace_readme'];
    const nextSnapshotText = JSON.stringify(snapshot);
    const oldEntries = entries.map((entry) => {
      if (entry.path === 'snapshot.json') {
        return { path: entry.path, data: Buffer.from(nextSnapshotText, 'utf8') };
      }
      if (entry.path === 'manifest.json') {
        const manifest = JSON.parse(entry.data.toString('utf8')) as Record<string, unknown>;
        manifest['snapshot_sha256'] = sha256(nextSnapshotText);
        return { path: entry.path, data: Buffer.from(JSON.stringify(manifest), 'utf8') };
      }
      return { path: entry.path, data: Buffer.from(entry.data) };
    });
    const oldTargetDir = mkdtempSync(join(tmpdir(), 'ailora-lt-fs-readme-old-'));
    const oldTargetDb = openAiloraDatabase({ dbPath: ':memory:' });
    cleanups.push(() => {
      oldTargetDb.close();
      rmSync(oldTargetDir, { recursive: true, force: true });
    });
    runMigrations(oldTargetDb);
    const oldRestore = await planAndRestoreBackup(
      oldTargetDb,
      oldTargetDir,
      { format: 'zip', zipBuffer: createZipArchive(oldEntries) },
      false,
    );
    expect(oldRestore.ok).toBe(true);
    const regenerated = getGoalWorkspaceManagedReadme(oldTargetDb, goal.id);
    expect(regenerated?.content_md).toContain('备份里的工作区');
    expect(regenerated?.content_md).toContain('notes/todo.md');

    // Day-0 reset clears the managed README table and indexed readme documents.
    const reset = await src.app.request('/api/system/reset', {
      method: 'POST',
      headers: src.headers,
      body: JSON.stringify({ confirm: 'RESET', keep_models: true, keep_vault: true }),
    });
    expect(reset.status).toBe(200);
    expect(
      (
        src.db.prepare('SELECT COUNT(*) AS cnt FROM goal_workspace_readme').get() as {
          cnt: number;
        }
      ).cnt,
    ).toBe(0);
  });
});

function spawnTestRun(
  db: ReturnType<typeof createRouteServer>['db'],
  key: string,
  overrides: Record<string, unknown> = {},
): { readonly id: string } {
  const store = new RunStore(db);
  return store.spawnRun({
    schema_version: '1.0',
    idempotency_key: key,
    trace_id: `tr-${key}`,
    thread_id: 'thread_main',
    session_key: 'ailora:web:thread_main',
    title: `回归运行 ${key}`,
    intent: 'regression test run',
    acceptance_criteria: [],
    mode: 'react',
    credential_scope: [],
    constraints: {
      max_rounds: 4,
      max_cost_usd: 1,
      timeout_ms: 60_000,
      durability: 'async',
    },
    input_refs: [],
    ...overrides,
  }).run;
}

describe('ADR-0079 review regressions', () => {
  it('keeps title-only restores honest, hides storage_path, and fails closed on mismatched/oversized current files', async () => {
    const s = createRouteServer();
    const item = await uploadText(s, { title: '旧标题', text: '同一正文' });

    // Title-only PUT with unchanged content never manufactures a duplicate version.
    const titleOnly = await s.app.request(`/api/library/${item.id}`, {
      method: 'PUT',
      headers: s.headers,
      body: JSON.stringify({ title: '新标题', content_text: '同一正文' }),
    });
    expect(titleOnly.status).toBe(200);
    expect(listLibraryItemRevisions(s.db, item.id)).toHaveLength(1);

    // Restoring rev 1 changes the title back, which is a real restored revision, not a no-op.
    const restoredRes = await s.app.request(`/api/library/${item.id}/revisions/1/restore`, {
      method: 'POST',
      headers: s.headers,
      body: '{}',
    });
    expect(restoredRes.status).toBe(200);
    const restored = (await restoredRes.json()) as {
      changed: boolean;
      unchanged: boolean;
      item: { id: string; title: string };
      revision: { rev: number } | null;
      revision_count: number;
    };
    expect(restored.changed).toBe(true);
    expect(restored.unchanged).toBe(false);
    expect(restored.revision?.rev).toBe(2);
    expect(restored.revision_count).toBe(2);
    expect(restored.item.title).toBe('旧标题');
    expect(JSON.stringify(restored)).not.toContain('storage_path');

    const exactAgain = await s.app.request(`/api/library/${item.id}/revisions/1/restore`, {
      method: 'POST',
      headers: s.headers,
      body: '{}',
    });
    expect(exactAgain.status).toBe(200);
    const exactBody = (await exactAgain.json()) as { changed: boolean; unchanged: boolean };
    expect(exactBody.changed).toBe(false);
    expect(exactBody.unchanged).toBe(true);
    expect(listLibraryItemRevisions(s.db, item.id)).toHaveLength(2);

    // A main file whose size/hash no longer matches metadata fails closed and is never deleted.
    const fileAbs = join(s.dir, 'library', `${item.id}.md`);
    writeFileSync(fileAbs, '被外部改动且长度不同', 'utf8');
    const conflictRes = await s.app.request(`/api/library/${item.id}`, {
      method: 'PUT',
      headers: s.headers,
      body: JSON.stringify({ content_text: '尝试覆盖' }),
    });
    expect(conflictRes.status).toBe(409);
    expect(readFileSync(fileAbs, 'utf8')).toBe('被外部改动且长度不同');
    expect(listLibraryItemRevisions(s.db, item.id)).toHaveLength(2);

    // An oversized main file also fails closed without deleting the user's bytes.
    const oversized = Buffer.alloc(16 * 1024 * 1024 + 1, 0x61);
    writeFileSync(fileAbs, oversized);
    const hugeRes = await s.app.request(`/api/library/${item.id}`, {
      method: 'PUT',
      headers: s.headers,
      body: JSON.stringify({ content_text: '尝试覆盖' }),
    });
    expect(hugeRes.status).toBe(409);
    expect(existsSync(fileAbs)).toBe(true);
    expect(readFileSync(fileAbs).byteLength).toBe(oversized.byteLength);

    // Even an exact-content no-op validates the current file; missing files never silently pass.
    const missingItem = await uploadText(s, { title: '缺失主文件.md', text: '同一正文' });
    const missingAbs = join(s.dir, 'library', `${missingItem.id}.md`);
    rmSync(missingAbs, { force: true });
    const missingRes = await s.app.request(`/api/library/${missingItem.id}`, {
      method: 'PUT',
      headers: s.headers,
      body: JSON.stringify({ content_text: '同一正文' }),
    });
    expect(missingRes.status).toBe(409);
    expect(existsSync(missingAbs)).toBe(false);
  });

  it('refuses symlinked revision directories when reading snapshots and purging files', async () => {
    const s = createRouteServer();
    const item = await uploadText(s, { title: '符号链接.md', text: '第一版内容' });
    await s.app.request(`/api/library/${item.id}`, {
      method: 'PUT',
      headers: s.headers,
      body: JSON.stringify({ content_text: '第二版内容' }),
    });
    const rev = listLibraryItemRevisions(s.db, item.id)[0]!;
    const itemDir = join(s.dir, 'library-revisions', sha256(item.id));
    const outside = mkdtempSync(join(tmpdir(), 'ailora-rev-outside-'));
    let linkedItemDir = false;
    cleanups.push(() => {
      if (linkedItemDir) {
        try {
          unlinkSync(itemDir);
        } catch {
          // already removed
        }
      }
      rmSync(outside, { recursive: true, force: true });
    });
    writeFileSync(join(outside, rev.storage_path.split('/').at(-1)!), '第二版内容');
    rmSync(itemDir, { recursive: true, force: true });
    try {
      symlinkSync(outside, itemDir, process.platform === 'win32' ? 'junction' : 'dir');
      linkedItemDir = true;
    } catch {
      return;
    }
    expect(() =>
      readSafeRevisionFile(s.dir, rev.storage_path, rev.content_hash, rev.bytes),
    ).toThrow();
    expect(() => readLibraryRevisionContent(s.db, s.dir, item.id, rev.rev)).toThrow();
    expect(() => exportBackupZip(s.db, s.dir, ['library_files'])).toThrow(/symbolic link/);
    writeFileSync(join(outside, 'keep.marker'), 'keep');
    withImmediateTx(s.db, () => {
      s.db.prepare('DELETE FROM library_items WHERE id = ?').run(item.id);
    });
    purgeLibraryRevisionFiles(s.db, s.dir, [item.id]);
    expect(readFileSync(join(outside, 'keep.marker'), 'utf8')).toBe('keep');

    // A symlinked revisions root is also never followed by cleanup.
    const item2 = await uploadText(s, { title: '根目录链接.md', text: '内容' });
    const rootLink = join(s.dir, 'library-revisions');
    rmSync(rootLink, { recursive: true, force: true });
    const outsideRoot = mkdtempSync(join(tmpdir(), 'ailora-rev-root-outside-'));
    let linkedRoot = false;
    cleanups.push(() => {
      if (linkedRoot) {
        try {
          unlinkSync(rootLink);
        } catch {
          // already removed
        }
      }
      rmSync(outsideRoot, { recursive: true, force: true });
    });
    mkdirSync(join(outsideRoot, sha256(item2.id)), { recursive: true });
    writeFileSync(join(outsideRoot, sha256(item2.id), 'keep.bin'), 'keep');
    try {
      symlinkSync(outsideRoot, rootLink, process.platform === 'win32' ? 'junction' : 'dir');
      linkedRoot = true;
    } catch {
      return;
    }
    withImmediateTx(s.db, () => {
      s.db.prepare('DELETE FROM library_items WHERE id = ?').run(item2.id);
    });
    purgeLibraryRevisionFiles(s.db, s.dir, [item2.id]);
    expect(readFileSync(join(outsideRoot, sha256(item2.id), 'keep.bin'), 'utf8')).toBe('keep');
  });

  it('cleans newly written revision snapshots when backup restore fails mid-write', async () => {
    const src = createRouteServer();
    await uploadText(src, { title: '备份一', text: 'alpha' });
    await uploadText(src, { title: '备份二', text: 'beta' });
    const backup = exportBackupZip(src.db, src.dir, ['library_files']);
    const entries = readZipArchive(backup.buffer);
    const snapshotEntry = entries.find((entry) => entry.path === 'snapshot.json')!;
    const snapshot = JSON.parse(snapshotEntry.data.toString('utf8')) as {
      library_files: { library_item_revisions: Array<{ item_id: string; storage_path: string }> };
    };
    const revisions = snapshot.library_files.library_item_revisions;
    expect(revisions.length).toBeGreaterThanOrEqual(2);
    const first = revisions[0]!;
    const second = revisions[1]!;

    const targetDir = mkdtempSync(join(tmpdir(), 'ailora-restore-fail-'));
    const targetDb = openAiloraDatabase({ dbPath: ':memory:' });
    cleanups.push(() => {
      targetDb.close();
      rmSync(targetDir, { recursive: true, force: true });
    });
    runMigrations(targetDb);
    mkdirSync(join(targetDir, 'library-revisions'), { recursive: true });
    writeFileSync(join(targetDir, 'library-revisions', sha256(second.item_id)), 'blocks directory');
    await expect(
      planAndRestoreBackup(targetDb, targetDir, { format: 'zip', zipBuffer: backup.buffer }, false),
    ).rejects.toThrow();
    expect(existsSync(join(targetDir, first.storage_path))).toBe(false);
    expect(
      (targetDb.prepare('SELECT COUNT(*) AS cnt FROM library_items').get() as { cnt: number }).cnt,
    ).toBe(0);
  });

  it('records revisions for worker collection publishes, board micro-cards, and built-in SOP Markdown', async () => {
    const s = createRouteServer();
    const bridge = createSqliteFallbackDeskBridge(s.db, s.dir, () => undefined);
    const store = new RunStore(s.db);
    const run = spawnTestRun(s.db, 'worker_revision_run');

    // Legacy worker item without a revision: first overwrite snapshots the baseline then adds new.
    insertLibraryRow(s, {
      id: 'lib_worker_legacy',
      title: '旧稿',
      mimeType: 'text/markdown',
      artifactKind: 'markdown',
      bytes: Buffer.from('第一版 worker\n', 'utf8'),
      storagePath: 'library/lib_worker_legacy.md',
    });
    s.db
      .prepare('UPDATE library_items SET source_run_id = ?, tags_json = ? WHERE id = ?')
      .run(run.id, JSON.stringify(['worker_source_path:notes/doc.md']), 'lib_worker_legacy');
    const overwritten = bridge.publishLibraryItem({
      runId: run.id,
      title: '旧稿',
      artifactKind: 'markdown',
      mimeType: 'text/markdown',
      bytes: Buffer.from('第二版 worker\n', 'utf8'),
      sourcePath: 'notes/doc.md',
    });
    expect(overwritten.libraryItemId).toBe('lib_worker_legacy');
    expect(readLibraryRevisionContent(s.db, s.dir, 'lib_worker_legacy', 1).text).toBe(
      '第一版 worker\n',
    );
    expect(readLibraryRevisionContent(s.db, s.dir, 'lib_worker_legacy', 2).text).toBe(
      '第二版 worker\n',
    );
    expect(readFileSync(join(s.dir, overwritten.storagePath), 'utf8')).toBe('第二版 worker\n');

    const fresh = bridge.publishLibraryItem({
      runId: run.id,
      title: '新稿.md',
      artifactKind: 'markdown',
      mimeType: 'text/markdown',
      bytes: Buffer.from('# 第一版\n', 'utf8'),
      sourcePath: 'notes/new.md',
    });
    expect(listLibraryItemRevisions(s.db, fresh.libraryItemId)).toHaveLength(1);
    bridge.publishLibraryItem({
      runId: run.id,
      title: '新稿.md',
      artifactKind: 'markdown',
      mimeType: 'text/markdown',
      bytes: Buffer.from('# 第二版\n', 'utf8'),
      sourcePath: 'notes/new.md',
    });
    const dedup = bridge.publishLibraryItem({
      runId: run.id,
      title: '新稿.md',
      artifactKind: 'markdown',
      mimeType: 'text/markdown',
      bytes: Buffer.from('# 第二版\n', 'utf8'),
      sourcePath: 'notes/new.md',
    });
    expect(dedup.libraryItemId).toBe(fresh.libraryItemId);
    expect(listLibraryItemRevisions(s.db, fresh.libraryItemId)).toHaveLength(2);

    // Board micro-card create/republish keeps single-file revision history.
    const board = bridge.publishBoard({
      runId: run.id,
      title: '计数器',
      summary: 'v1',
      html: '<html><body>v1</body></html>',
    });
    expect(listLibraryItemRevisions(s.db, board.libraryItemId)).toHaveLength(1);
    const boardAgain = bridge.publishBoard({
      boardId: board.boardId,
      runId: run.id,
      title: '计数器',
      summary: 'v2',
      html: '<html><body>v2</body></html>',
    });
    expect(boardAgain.libraryItemId).toBe(board.libraryItemId);
    const boardRevs = listLibraryItemRevisions(s.db, board.libraryItemId);
    expect(boardRevs).toHaveLength(2);
    expect(boardRevs.find((row) => row.rev === 1)?.content_hash).not.toBe(
      boardRevs.find((row) => row.rev === 2)?.content_hash,
    );
    expect(readFileSync(join(s.dir, 'library', `${board.boardId}.html`), 'utf8')).toContain(
      '<body>v2</body>',
    );

    // Built-in SOP archive publication writes its Markdown + initial revision atomically.
    s.db.prepare("UPDATE runs SET status = 'completed' WHERE id = ?").run(run.id);
    const sopRun = spawnTestRun(s.db, 'sop_revision_run', {
      mode: 'sop',
      sop_id: 'sop.digest.daily',
    });
    const worker = new RunWorker(
      s.db,
      store,
      { isTierReady: () => false } as unknown as ModelGateway,
      undefined,
      { dataDir: s.dir },
    );
    await worker.drainQueuedRuns(1);
    expect(store.requireRun(sopRun.id).status).toBe('completed');
    const sopItem = s.db
      .prepare('SELECT id, storage_path FROM library_items WHERE source_run_id = ?')
      .get(sopRun.id) as { id: string; storage_path: string } | undefined;
    expect(sopItem).toBeTruthy();
    const sopRevs = listLibraryItemRevisions(s.db, sopItem!.id);
    expect(sopRevs).toHaveLength(1);
    const sopSnapshot = readLibraryRevisionContent(s.db, s.dir, sopItem!.id, 1);
    expect(sopSnapshot.text).toBe(readFileSync(join(s.dir, sopItem!.storage_path), 'utf8'));
  });

  it('refreshes the managed workspace README for manage_watch tools and routine watch goals', async () => {
    const s = createRouteServer();
    const tools = createInteractionAgentTools({
      db: s.db,
      runStore: new RunStore(s.db),
      threadId: 'thread_main',
      traceId: 'tr_readme_tool',
      dataDir: s.dir,
      flushEvents: () => undefined,
    });
    const manageWatch = tools.manage_watch as unknown as {
      execute?: (args: Record<string, unknown>, opts: Record<string, unknown>) => Promise<unknown>;
    };
    const created = (await manageWatch.execute!(
      { action: 'create', kind: 'goal', title: '工具关注', subtitle: '工具用途' },
      {},
    )) as { ok: boolean; goal_id: string };
    expect(created.ok).toBe(true);
    expect(getGoalWorkspaceManagedReadme(s.db, created.goal_id)?.content_md).toContain('工具用途');
    await manageWatch.execute!(
      {
        action: 'update',
        goal_id: created.goal_id,
        title: '工具新关注',
        subtitle: '工具新用途',
      },
      {},
    );
    const toolReadme = getGoalWorkspaceManagedReadme(s.db, created.goal_id);
    expect(toolReadme?.content_md).toContain('工具新关注');
    expect(toolReadme?.content_md).toContain('工具新用途');

    const routineGoal = findOrCreateWatchGoal(s.db, {
      threadId: 'thread_main',
      title: '约定关注',
      nowIso: NOW,
    });
    expect(routineGoal.created).toBe(true);
    expect(getGoalWorkspaceManagedReadme(s.db, routineGoal.goal.id)?.content_md).toContain(
      '约定关注',
    );
    const withSubtitle = findOrCreateWatchGoal(s.db, {
      threadId: 'thread_main',
      title: '约定关注',
      subtitle: '约定补充用途',
      nowIso: NOW,
    });
    expect(withSubtitle.goal.id).toBe(routineGoal.goal.id);
    expect(getGoalWorkspaceManagedReadme(s.db, routineGoal.goal.id)?.content_md).toContain(
      '约定补充用途',
    );
  });

  it('excludes credential-like device paths from name/content search and caps every snippet at 160 chars', async () => {
    const s = createRouteServer();
    mkdirSync(join(s.dir, 'secrets'), { recursive: true });
    mkdirSync(join(s.dir, 'keys'), { recursive: true });
    writeFileSync(join(s.dir, 'secrets', 'token.txt'), '机密设备内容：玄冰貔貅');
    writeFileSync(join(s.dir, 'keys', 'id_rsa'), '机密设备内容：玄冰貔貅');
    writeFileSync(join(s.dir, 'credentials.json'), '{"value":"机密设备内容：玄冰貔貅"}');
    writeFileSync(join(s.dir, 'passwords.txt'), '机密设备内容：玄冰貔貅');
    mkdirSync(join(s.dir, 'device-notes'), { recursive: true });
    writeFileSync(
      join(s.dir, 'device-notes', 'long.txt'),
      `${'前'.repeat(300)}都a${'后'.repeat(300)}`,
    );
    const contentRes = await s.app.request('/api/search?q=' + encodeURIComponent('玄冰貔貅'), {
      headers: s.headers,
    });
    const contentBody = (await contentRes.json()) as {
      workspace_files: Array<{ path: string; name: string; snippet: string }>;
    };
    expect(contentBody.workspace_files).toEqual([]);
    const json = JSON.stringify(contentBody);
    expect(json).not.toContain('token.txt');
    expect(json).not.toContain('id_rsa');
    expect(json).not.toContain('passwords.txt');
    expect(json).not.toContain('credentials.json');
    for (const query of ['token.txt', 'id_rsa', 'passwords', 'credentials']) {
      const res = await s.app.request('/api/search?q=' + encodeURIComponent(query), {
        headers: s.headers,
      });
      const body = (await res.json()) as { workspace_files: Array<{ path: string }> };
      expect(
        body.workspace_files.some((row) =>
          /token\.txt|id_rsa|passwords|credentials/.test(row.path),
        ),
      ).toBe(false);
    }

    const snippetRes = await s.app.request('/api/search?q=' + encodeURIComponent('都a'), {
      headers: s.headers,
    });
    const snippetBody = (await snippetRes.json()) as {
      workspace_files: Array<{ name: string; snippet: string }>;
    };
    const longHit = snippetBody.workspace_files.find((row) => row.name === 'long.txt');
    expect(longHit).toBeTruthy();
    expect(longHit!.snippet).toContain('都a');
    for (const row of snippetBody.workspace_files) {
      expect(row.snippet.length).toBeLessThanOrEqual(160);
    }
  });

  it('drops revision history when a micro-card converts to an app bundle so backup restore stays valid', async () => {
    const s = createRouteServer();
    const bridge = createSqliteFallbackDeskBridge(s.db, s.dir, () => undefined);
    const micro = bridge.publishBoard({
      title: '转换应用',
      summary: 'v1',
      html: '<html><body><button>v1</button></body></html>',
    });
    expect(listLibraryItemRevisions(s.db, micro.libraryItemId)).toHaveLength(1);
    const bundleRoot = mkdtempSync(join(tmpdir(), 'ailora-convert-bundle-'));
    cleanups.push(() => rmSync(bundleRoot, { recursive: true, force: true }));
    const sourceDir = join(bundleRoot, 'dist');
    mkdirSync(sourceDir, { recursive: true });
    writeFileSync(
      join(sourceDir, 'index.html'),
      '<!doctype html><html><body><button id="go">Go</button></body></html>',
    );
    const stored = storeBundleDirectory(s.dir, sourceDir);
    const converted = bridge.publishBoard({
      boardId: micro.boardId,
      title: '转换应用',
      summary: 'bundle',
      presentationSurface: 'app_bundle',
      html: '',
      bundleStoragePath: stored.storagePath,
      bundleManifestJson: stored.manifestJson,
    });
    expect(converted.libraryItemId).toBe(micro.libraryItemId);
    expect(listLibraryItemRevisions(s.db, micro.libraryItemId)).toHaveLength(0);
    const itemDir = join(s.dir, 'library-revisions', sha256(micro.libraryItemId));
    expect(existsSync(itemDir) ? readdirSync(itemDir).length : 0).toBe(0);

    const backup = exportBackupZip(s.db, s.dir, ['library_files']);
    const targetDir = mkdtempSync(join(tmpdir(), 'ailora-convert-restore-'));
    const targetDb = openAiloraDatabase({ dbPath: ':memory:' });
    cleanups.push(() => {
      targetDb.close();
      rmSync(targetDir, { recursive: true, force: true });
    });
    runMigrations(targetDb);
    const restored = await planAndRestoreBackup(
      targetDb,
      targetDir,
      { format: 'zip', zipBuffer: backup.buffer },
      false,
    );
    expect(restored.ok).toBe(true);
    const restoredItem = targetDb
      .prepare('SELECT presentation_surface FROM library_items WHERE id = ?')
      .get(micro.libraryItemId) as { presentation_surface: string } | undefined;
    expect(restoredItem?.presentation_surface).toBe('app_bundle');
    expect(
      (
        targetDb
          .prepare('SELECT COUNT(*) AS cnt FROM library_item_revisions WHERE item_id = ?')
          .get(micro.libraryItemId) as { cnt: number }
      ).cnt,
    ).toBe(0);
  });

  it('rejects revisions for media, PDF, and binary content while never snapshotting binary baselines', async () => {
    const s = createRouteServer();
    const cases = [
      {
        title: '图片.png',
        mime: 'image/png',
        bytes: Buffer.from([0x89, 0x50, 0x4e, 0x47, 0, 1, 2, 3, 255]),
      },
      {
        title: '文档.pdf',
        mime: 'application/pdf',
        bytes: Buffer.from('%PDF-1.7\n%%EOF', 'utf8'),
      },
      {
        title: '数据.bin',
        mime: 'application/octet-stream',
        bytes: Buffer.from([0, 1, 2, 3, 255, 254, 253]),
      },
      {
        title: '伪装文本.txt',
        mime: 'text/plain',
        bytes: Buffer.from([0, 1, 2, 3, 255]),
      },
    ];
    for (const entry of cases) {
      const uploadRes = await s.app.request('/api/library/upload', {
        method: 'POST',
        headers: s.headers,
        body: JSON.stringify({
          title: entry.title,
          mime_type: entry.mime,
          content_base64: entry.bytes.toString('base64'),
        }),
      });
      expect(uploadRes.status).toBe(201);
      const item = (await uploadRes.json()) as { id: string };
      expect(listLibraryItemRevisions(s.db, item.id)).toHaveLength(0);

      expect(
        (await s.app.request(`/api/library/${item.id}/revisions`, { headers: s.headers })).status,
      ).toBe(409);
      const putRes = await s.app.request(`/api/library/${item.id}`, {
        method: 'PUT',
        headers: s.headers,
        body: JSON.stringify({ content_text: '尝试改写成文本' }),
      });
      expect(putRes.status).toBe(409);
      expect(listLibraryItemRevisions(s.db, item.id)).toHaveLength(0);
      const rawRes = await s.app.request(`/api/library/${item.id}/raw`, { headers: s.headers });
      expect(Buffer.from(await rawRes.arrayBuffer())).toEqual(entry.bytes);
      const itemDir = join(s.dir, 'library-revisions', sha256(item.id));
      expect(existsSync(itemDir) ? readdirSync(itemDir).length : 0).toBe(0);
    }

    // A binary legacy item converted to text by a worker publish never snapshots binary bytes;
    // once the item is real text, later edits resume versioning with a text baseline.
    const bridge = createSqliteFallbackDeskBridge(s.db, s.dir, () => undefined);
    const run = spawnTestRun(s.db, 'binary_to_text_publish');
    const binaryItem = bridge.publishLibraryItem({
      runId: run.id,
      title: '记录.txt',
      artifactKind: 'file',
      mimeType: 'application/octet-stream',
      bytes: Buffer.from([0, 1, 2, 3, 255, 254]),
      sourcePath: 'artifacts/record.txt',
    });
    expect(listLibraryItemRevisions(s.db, binaryItem.libraryItemId)).toHaveLength(0);
    const converted = bridge.publishLibraryItem({
      runId: run.id,
      title: '记录.txt',
      artifactKind: 'file',
      mimeType: 'text/plain',
      bytes: Buffer.from('第一版文本', 'utf8'),
      sourcePath: 'artifacts/record.txt',
    });
    expect(converted.libraryItemId).toBe(binaryItem.libraryItemId);
    expect(listLibraryItemRevisions(s.db, converted.libraryItemId)).toHaveLength(0);
    expect(readFileSync(join(s.dir, converted.storagePath), 'utf8')).toBe('第一版文本');

    const next = bridge.publishLibraryItem({
      runId: run.id,
      title: '记录.txt',
      artifactKind: 'file',
      mimeType: 'text/plain',
      bytes: Buffer.from('第二版文本', 'utf8'),
      sourcePath: 'artifacts/record.txt',
    });
    const revisions = listLibraryItemRevisions(s.db, next.libraryItemId);
    expect(revisions.map((revision) => revision.rev)).toEqual([2, 1]);
    expect(readLibraryRevisionContent(s.db, s.dir, next.libraryItemId, 1).text).toBe('第一版文本');
    expect(readLibraryRevisionContent(s.db, s.dir, next.libraryItemId, 2).text).toBe('第二版文本');
  });

  it('keeps credential-like filenames usable for explicit file access while README/search still filter them', async () => {
    const s = createRouteServer();
    const uploadRes = await s.app.request('/api/library/upload', {
      method: 'POST',
      headers: s.headers,
      body: JSON.stringify({
        title: 'session.token',
        mime_type: 'text/plain',
        content_text: '令牌笔记正文',
      }),
    });
    expect(uploadRes.status).toBe(201);
    const uploaded = (await uploadRes.json()) as { id: string };
    const rawRes = await s.app.request(`/api/library/${uploaded.id}/raw`, { headers: s.headers });
    expect(rawRes.status).toBe(200);
    expect(await rawRes.text()).toBe('令牌笔记正文');
    expect(
      (await s.app.request(`/api/library/${uploaded.id}/revisions`, { headers: s.headers })).status,
    ).toBe(200);

    mkdirSync(join(s.dir, 'device-notes'), { recursive: true });
    mkdirSync(join(s.dir, 'keys'), { recursive: true });
    writeFileSync(join(s.dir, 'device-notes', 'secret-santa.md'), '聚会内容：桃酥点心');
    writeFileSync(join(s.dir, 'device-notes', 'password-policy.md'), '密码说明：桃酥点心');
    writeFileSync(join(s.dir, 'keys', 'readme.md'), '目录说明：桃酥点心');

    const notesTree = (await (
      await s.app.request('/api/fs/tree?path=/device-notes', { headers: s.headers })
    ).json()) as { entries: Array<{ name: string; kind: string }> };
    expect(notesTree.entries.map((entry) => entry.name)).toEqual(
      expect.arrayContaining(['secret-santa.md', 'password-policy.md']),
    );
    const rootTree = (await (
      await s.app.request('/api/fs/tree?path=/', { headers: s.headers })
    ).json()) as { entries: Array<{ name: string }> };
    expect(rootTree.entries.some((entry) => entry.name === 'keys')).toBe(true);
    const keysTree = (await (
      await s.app.request('/api/fs/tree?path=/keys', { headers: s.headers })
    ).json()) as { entries: Array<{ name: string }> };
    expect(keysTree.entries.some((entry) => entry.name === 'readme.md')).toBe(true);

    // Device search and managed README still skip credential-like segments without blocking I/O.
    const searchRes = await s.app.request('/api/search?q=' + encodeURIComponent('桃酥点心'), {
      headers: s.headers,
    });
    const searchBody = (await searchRes.json()) as {
      workspace_files: Array<{ path: string }>;
    };
    expect(searchBody.workspace_files).toEqual([]);
    const goal = await addGoal(s, { title: '敏感命名边界', subtitle: '检查过滤' });
    const readme = getGoalWorkspaceManagedReadme(s.db, goal.id);
    expect(readme?.content_md).not.toContain('secret-santa.md');
    expect(readme?.content_md).not.toContain('password-policy.md');
  });

  it('publishes >16 MiB and binary worker artifacts without breaking revision bounds or corrupting bytes', async () => {
    const s = createRouteServer();
    const bridge = createSqliteFallbackDeskBridge(s.db, s.dir, () => undefined);
    const run = spawnTestRun(s.db, 'large_publish_run');
    const huge = Buffer.alloc(16 * 1024 * 1024 + 1, 0x61);
    const large = bridge.publishLibraryItem({
      runId: run.id,
      title: '大文件.txt',
      artifactKind: 'file',
      mimeType: 'text/plain',
      bytes: huge,
      sourcePath: 'artifacts/big.txt',
    });
    expect(listLibraryItemRevisions(s.db, large.libraryItemId)).toHaveLength(0);
    expect(readFileSync(join(s.dir, large.storagePath)).byteLength).toBe(huge.byteLength);

    // Replacing a >16 MiB item with small text still succeeds safely (unversioned overwrite).
    const small = bridge.publishLibraryItem({
      runId: run.id,
      title: '大文件.txt',
      artifactKind: 'file',
      mimeType: 'text/plain',
      bytes: Buffer.from('small text', 'utf8'),
      sourcePath: 'artifacts/big.txt',
    });
    expect(small.libraryItemId).toBe(large.libraryItemId);
    expect(readFileSync(join(s.dir, small.storagePath), 'utf8')).toBe('small text');
    expect(listLibraryItemRevisions(s.db, large.libraryItemId)).toHaveLength(0);

    const mediaBytes = Buffer.from([0, 1, 2, 3, 255]);
    const media = bridge.publishLibraryItem({
      runId: run.id,
      title: '片段.mp4',
      artifactKind: 'media',
      mimeType: 'video/mp4',
      bytes: mediaBytes,
      sourcePath: 'artifacts/clip.mp4',
    });
    expect(listLibraryItemRevisions(s.db, media.libraryItemId)).toHaveLength(0);
    expect(readFileSync(join(s.dir, media.storagePath))).toEqual(mediaBytes);
  });

  it('purges revision files via housekeeping expiry, bulk/board permanent delete, and clears deleted Goal projections', async () => {
    const s = createRouteServer();
    const hkItem = await uploadText(s, { title: '过期回收站.md', text: '第一版' });
    await s.app.request(`/api/library/${hkItem.id}`, {
      method: 'PUT',
      headers: s.headers,
      body: JSON.stringify({ content_text: '第二版' }),
    });
    const hkDir = join(s.dir, 'library-revisions', sha256(hkItem.id));
    expect(existsSync(hkDir)).toBe(true);
    await s.app.request(`/api/library/${hkItem.id}`, { method: 'DELETE', headers: s.headers });
    s.db
      .prepare('UPDATE library_items SET deleted_at = ? WHERE id = ?')
      .run('2020-01-01T00:00:00.000Z', hkItem.id);
    const report = runNightlyHousekeeping({
      db: s.db,
      dataDir: s.dir,
      nowMs: Date.parse('2026-12-23T10:00:00.000Z'),
      diskUsedRatioFn: () => 0.1,
    });
    expect(report.purgedTrashItems).toBeGreaterThanOrEqual(1);
    expect(
      s.db.prepare('SELECT id FROM library_items WHERE id = ?').get(hkItem.id),
    ).toBeUndefined();
    expect(existsSync(hkDir)).toBe(false);

    const bulkItem = await uploadText(s, { title: '批量删除.md', text: '第一版' });
    await s.app.request(`/api/library/${bulkItem.id}`, {
      method: 'PUT',
      headers: s.headers,
      body: JSON.stringify({ content_text: '第二版' }),
    });
    const bulkDir = join(s.dir, 'library-revisions', sha256(bulkItem.id));
    await s.app.request(`/api/library/${bulkItem.id}`, { method: 'DELETE', headers: s.headers });
    const bulkRes = await s.app.request('/api/library/bulk', {
      method: 'POST',
      headers: s.headers,
      body: JSON.stringify({ action: 'permanent_delete', library_item_ids: [bulkItem.id] }),
    });
    expect(bulkRes.status).toBe(200);
    expect(existsSync(bulkDir)).toBe(false);

    const bridge = createSqliteFallbackDeskBridge(s.db, s.dir, () => undefined);
    const board = bridge.publishBoard({
      title: '待删除应用',
      summary: 'v1',
      html: '<html><body>v1</body></html>',
    });
    const boardDir = join(s.dir, 'library-revisions', sha256(board.libraryItemId));
    expect(listLibraryItemRevisions(s.db, board.libraryItemId)).toHaveLength(1);
    const boardDel = await s.app.request(`/api/boards/${board.boardId}?permanent=true`, {
      method: 'DELETE',
      headers: s.headers,
    });
    expect(boardDel.status).toBe(200);
    expect(existsSync(boardDir)).toBe(false);

    const goal = await addGoal(s, { title: '待删除目标', subtitle: '索引清理' });
    await commitWorkspace(s, goal.id, 0, [{ path: 'notes/doc.md', content: '内容' }]);
    flushSearchIndex(s.db, s.dir);
    const goalDel = await s.app.request(`/api/goals/${goal.id}`, {
      method: 'DELETE',
      headers: s.headers,
    });
    expect(goalDel.status).toBe(200);
    expect(
      s.db
        .prepare(
          "SELECT COUNT(*) AS cnt FROM search_index_pending WHERE entity_kind = 'workspace_file' AND entity_id = ?",
        )
        .get(goal.id),
    ).toEqual({ cnt: 0 });
    expect(
      s.db
        .prepare('SELECT COUNT(*) AS cnt FROM workspace_search_fts WHERE goal_id = ?')
        .get(goal.id),
    ).toEqual({ cnt: 0 });
  });
});

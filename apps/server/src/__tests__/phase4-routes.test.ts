import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { MockLanguageModelV4, simulateReadableStream } from 'ai/test';
import { afterEach, describe, expect, it } from 'vitest';
import { ApprovalGate } from '../approval/index.js';
import {
  openAiloraDatabase,
  parseJsonPreservingOverflow,
  putAppKv,
  runMigrations,
  stringifyJsonPreservingOverflow,
} from '../db/index.js';
import {
  AuthAndPairingService,
  MainTurnRouter,
  RealtimeWsHub,
  createInteractionApp,
} from '../interaction/index.js';
import { ModelGateway } from '../llm/index.js';
import { RunStore } from '../orchestrator/index.js';
import { AttentionGate, IdentityAndMarkdownProjector, MemorySteward } from '../steward/index.js';
import { SealedVault, SecretRedactor } from '../vault/index.js';

const NOW = '2026-12-20T11:00:00.000Z';

function createRouteServer() {
  const dir = mkdtempSync(join(tmpdir(), 'ailora-phase4-http-'));
  const db = openAiloraDatabase({ dbPath: ':memory:' });
  runMigrations(db);
  const vault = new SealedVault(join(dir, 'vault.enc'), new SecretRedactor());
  vault.create('phase4-route-test-master-key');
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
  const creds = auth.issueDeviceCredentials({ name: 'Phase4 Test', platform: 'cli' });
  const headers = {
    authorization: `Bearer ${creds.deviceToken}`,
    'content-type': 'application/json',
  };
  const cleanup = () => {
    vault.lock();
    db.close();
    rmSync(dir, { recursive: true, force: true });
  };
  return { dir, db, app, headers, cleanup };
}

let cleanupFn: (() => void) | null = null;
afterEach(() => {
  cleanupFn?.();
  cleanupFn = null;
});

describe('ADR-0072 Phase 4 HTTP routes', () => {
  it('hides workspace threads by default and rejects direct workspace PATCH/DELETE', async () => {
    const h = createRouteServer();
    cleanupFn = h.cleanup;
    h.db
      .prepare(
        `INSERT INTO goals (id, kind, parent_id, title, status, thread_id, created_at, updated_at)
         VALUES ('gol_http', 'goal', NULL, 'HTTP 目标', 'active', 'thread_main', ?, ?)`,
      )
      .run(NOW, NOW);
    const ensure = await h.app.request('/api/goals/gol_http/workspace/ensure', {
      method: 'POST',
      headers: h.headers,
      body: '{}',
    });
    expect(ensure.status).toBe(200);
    const workspace = (await ensure.json()) as { workspace_thread_id: string };
    expect(workspace.workspace_thread_id).toMatch(/^thr_ws_/);

    const defaultList = await h.app.request('/api/threads', { headers: h.headers });
    expect(defaultList.status).toBe(200);
    const defaultItems = (
      (await defaultList.json()) as { items: Array<{ id: string; kind: string }> }
    ).items;
    expect(defaultItems.some((item) => item.kind === 'workspace')).toBe(false);
    expect(defaultItems.some((item) => item.id === workspace.workspace_thread_id)).toBe(false);

    const withWs = await h.app.request('/api/threads?include_workspace=1', { headers: h.headers });
    const wsItems = ((await withWs.json()) as { items: Array<{ id: string; kind: string }> }).items;
    expect(
      wsItems.some(
        (item) => item.id === workspace.workspace_thread_id && item.kind === 'workspace',
      ),
    ).toBe(true);

    const patch = await h.app.request(`/api/threads/${workspace.workspace_thread_id}`, {
      method: 'PATCH',
      headers: h.headers,
      body: JSON.stringify({ title: 'hijack' }),
    });
    expect(patch.status).toBe(409);
    const del = await h.app.request(`/api/threads/${workspace.workspace_thread_id}`, {
      method: 'DELETE',
      headers: h.headers,
    });
    expect(del.status).toBe(409);
    expect(
      h.db.prepare('SELECT id FROM threads WHERE id = ?').get(workspace.workspace_thread_id),
    ).toBeTruthy();
  });

  it('excludes hidden workspace thread messages from global search', async () => {
    const h = createRouteServer();
    cleanupFn = h.cleanup;
    h.db
      .prepare(
        `INSERT INTO threads (id, kind, title, pinned, created_at, updated_at)
         VALUES ('thr_search_visible', 'branch', '可见对话', 0, ?, ?),
                ('thr_search_ws', 'workspace', '关注 · 隐藏工作区', 0, ?, ?)`,
      )
      .run(NOW, NOW, NOW, NOW);
    h.db
      .prepare(
        `INSERT INTO messages (id, thread_id, role, content_json, created_at)
         VALUES ('msg_search_visible', 'thr_search_visible', 'user', ?, ?),
                ('msg_search_ws', 'thr_search_ws', 'user', ?, ?)`,
      )
      .run(
        JSON.stringify({ text: 'workspaceleak visible message' }),
        NOW,
        JSON.stringify({ text: 'workspaceleak hidden message' }),
        NOW,
      );
    h.db
      .prepare(
        `INSERT INTO messages_fts (message_id, thread_id, body_text)
         VALUES ('msg_search_visible', 'thr_search_visible', 'workspaceleak visible message'),
                ('msg_search_ws', 'thr_search_ws', 'workspaceleak hidden message')`,
      )
      .run();
    const res = await h.app.request('/api/search?q=workspaceleak', { headers: h.headers });
    expect(res.status).toBe(200);
    const body = (await res.json()) as {
      messages: Array<{ id: string; thread_id: string; thread_title: string }>;
    };
    expect(body.messages.map((m) => m.id)).toContain('msg_search_visible');
    expect(body.messages.map((m) => m.id)).not.toContain('msg_search_ws');
    expect(body.messages.every((m) => m.thread_id !== 'thr_search_ws')).toBe(true);
    expect(body.messages.every((m) => m.thread_title !== '关注 · 隐藏工作区')).toBe(true);
  });

  it('serves app_kv version conflicts/spill and declared App actions through routines', async () => {
    const h = createRouteServer();
    cleanupFn = h.cleanup;
    const createBoard = await h.app.request('/api/boards', {
      method: 'POST',
      headers: h.headers,
      body: JSON.stringify({
        schema_version: '1.0',
        id: 'brd_http',
        slug: 'http-app',
        title: 'HTTP 应用',
        icon: 'check',
        kind: 'html_app',
        pinned_to_rail: true,
        entry_path: 'library/http-app.html',
        actions: [
          {
            id: 'run_now',
            label: '立即刷新',
            kind: 'task',
            trigger: 'click',
            required_approval_class: 'confirm',
            routine: { intent: '刷新应用', max_cost_usd: 0.3 },
          },
          {
            id: 'daily',
            label: '每日刷新',
            kind: 'task',
            trigger: 'schedule',
            required_approval_class: 'none',
            routine: { cron_expr: '0 9 * * *', intent: '每日刷新', permission_mode: 'auto' },
          },
        ],
      }),
    });
    expect(createBoard.status).toBe(201);
    const created = (await createBoard.json()) as {
      config_json: string;
      workspace_thread_id: string | null;
    };
    expect(created.workspace_thread_id).toBeNull();
    expect(JSON.parse(created.config_json).actions).toHaveLength(2);

    // Board state PATCH goes to app_kv; config_json archive is never dual-written.
    const patch = await h.app.request('/api/boards/brd_http', {
      method: 'PATCH',
      headers: h.headers,
      body: JSON.stringify({ state: { count: 3 } }),
    });
    expect(patch.status).toBe(200);
    const patched = (await patch.json()) as { config_json: string };
    expect(JSON.parse(patched.config_json).state).toEqual({ count: 3 });
    const archive = h.db.prepare("SELECT config_json FROM boards WHERE id = 'brd_http'").get() as {
      config_json: string;
    };
    expect(JSON.parse(archive.config_json)).not.toHaveProperty('state');
    expect(
      h.db
        .prepare(
          "SELECT value_json FROM app_kv WHERE owner_kind = 'board' AND owner_id = 'brd_http' AND key = 'count'",
        )
        .get(),
    ).toEqual({ value_json: '3' });

    // Optimistic KV versioning + conflict body.
    const put1 = await h.app.request('/api/boards/brd_http/kv/counter', {
      method: 'PUT',
      headers: h.headers,
      body: JSON.stringify({ value: { n: 1 }, expected_version: 0 }),
    });
    expect(put1.status).toBe(201);
    const conflict = await h.app.request('/api/boards/brd_http/kv/counter', {
      method: 'PUT',
      headers: h.headers,
      body: JSON.stringify({ value: { n: 2 }, expected_version: 0 }),
    });
    expect(conflict.status).toBe(409);
    const conflictBody = (await conflict.json()) as {
      ok: boolean;
      code: string;
      error: string;
      current: { version: number } | null;
    };
    expect(conflictBody).toMatchObject({
      ok: false,
      code: 'app_kv_conflict',
      error: 'app_kv_conflict',
      current: { version: 1 },
    });
    const put2 = await h.app.request('/api/boards/brd_http/kv/counter', {
      method: 'PUT',
      headers: h.headers,
      body: JSON.stringify({ value: { n: 2 }, expected_version: 1 }),
    });
    expect(put2.status).toBe(200);

    // Large value route spills transparently.
    const huge = JSON.stringify({ blob: 'h'.repeat(150 * 1024) });
    const putHuge = await h.app.request('/api/boards/brd_http/kv/huge', {
      method: 'PUT',
      headers: h.headers,
      body: JSON.stringify({ value_json: huge, data_class: 'telemetry_snapshot' }),
    });
    expect(putHuge.status).toBe(201);
    const getHuge = await h.app.request('/api/boards/brd_http/kv/huge', {
      headers: h.headers,
    });
    expect(getHuge.status).toBe(200);
    const hugeItem = (
      (await getHuge.json()) as {
        item: { value_json: string; spilled: boolean; data_class: string; value: { blob: string } };
      }
    ).item;
    expect(hugeItem.spilled).toBe(true);
    expect(hugeItem.data_class).toBe('telemetry_snapshot');
    expect(hugeItem.value.blob.length).toBe(150 * 1024);
    expect(hugeItem.value_json).toBe(huge);

    const list = await h.app.request('/api/boards/brd_http/kv?data_class=user_data', {
      headers: h.headers,
    });
    expect(list.status).toBe(200);
    const listItems = ((await list.json()) as { items: Array<{ key: string }> }).items;
    expect(listItems.map((item) => item.key)).toContain('counter');
    expect(listItems.map((item) => item.key)).not.toContain('huge');

    const malformedDelete = await h.app.request(
      '/api/boards/brd_http/kv/counter?expected_version=abc',
      { method: 'DELETE', headers: h.headers },
    );
    expect(malformedDelete.status).toBe(400);
    const floatDelete = await h.app.request(
      '/api/boards/brd_http/kv/counter?expected_version=2.0',
      {
        method: 'DELETE',
        headers: h.headers,
      },
    );
    expect(floatDelete.status).toBe(400);
    expect(
      h.db
        .prepare(
          "SELECT version FROM app_kv WHERE owner_kind = 'board' AND owner_id = 'brd_http' AND key = 'counter'",
        )
        .get(),
    ).toEqual({ version: 2 });
    const badDelete = await h.app.request('/api/boards/brd_http/kv/counter?expected_version=1', {
      method: 'DELETE',
      headers: h.headers,
    });
    expect(badDelete.status).toBe(409);
    const okDelete = await h.app.request('/api/boards/brd_http/kv/counter?expected_version=2', {
      method: 'DELETE',
      headers: h.headers,
    });
    expect(okDelete.status).toBe(200);

    // Goal app_kv works before workspace initialization but only while Goal exists.
    const goalPut = await h.app.request('/api/goals/gol_missing/kv/a', {
      method: 'PUT',
      headers: h.headers,
      body: JSON.stringify({ value: 1 }),
    });
    expect(goalPut.status).toBe(404);

    // Declared action trigger creates a routine/run in the App workspace with delivery on main.
    const trigger = await h.app.request('/api/boards/brd_http/actions/run_now', {
      method: 'POST',
      headers: h.headers,
      body: '{}',
    });
    expect(trigger.status).toBe(201);
    const triggered = (await trigger.json()) as { run: { id: string; thread_id: string } };
    expect(triggered.run.thread_id).toMatch(/^thr_ws_/);
    expect(
      (
        h.db.prepare('SELECT kind FROM threads WHERE id = ?').get(triggered.run.thread_id) as {
          kind: string;
        }
      ).kind,
    ).toBe('workspace');
    const meta = JSON.parse(
      (
        h.db
          .prepare("SELECT value_json FROM run_context WHERE run_id = ? AND key = 'task_meta'")
          .get(triggered.run.id) as { value_json: string }
      ).value_json,
    ) as Record<string, unknown>;
    expect(meta).toMatchObject({
      app_action_id: 'run_now',
      board_id: 'brd_http',
      delivery_thread_id: 'thread_main',
      workspace_thread_id: triggered.run.thread_id,
    });
    const undeclared = await h.app.request('/api/boards/brd_http/actions/unknown', {
      method: 'POST',
      headers: h.headers,
      body: '{}',
    });
    expect(undeclared.status).toBe(404);
    const ensureBoardWs = await h.app.request('/api/boards/brd_http/workspace/ensure', {
      method: 'POST',
      headers: h.headers,
      body: '{}',
    });
    expect(ensureBoardWs.status).toBe(200);
    expect(await ensureBoardWs.json()).toMatchObject({
      ok: true,
      board_id: 'brd_http',
      workspace_thread_id: triggered.run.thread_id,
      created: false,
    });

    // Trashing the App pauses its action routine and prevents click triggers while trashed.
    const trash = await h.app.request('/api/boards/brd_http', {
      method: 'DELETE',
      headers: h.headers,
    });
    expect(trash.status).toBe(200);
    const daily = h.db
      .prepare(
        `SELECT enabled, paused_by FROM routines
         WHERE json_valid(config_json) = 1
           AND json_extract(config_json, '$.board_id') = 'brd_http'
           AND json_extract(config_json, '$.app_action_id') = 'daily'`,
      )
      .get() as { enabled: number; paused_by: string | null };
    expect(daily).toEqual({ enabled: 0, paused_by: 'goal_lifecycle' });
    const trashedTrigger = await h.app.request('/api/boards/brd_http/actions/run_now', {
      method: 'POST',
      headers: h.headers,
      body: '{}',
    });
    expect(trashedTrigger.status).toBe(404);
    const restore = await h.app.request('/api/boards/brd_http/restore', {
      method: 'POST',
      headers: h.headers,
      body: '{}',
    });
    expect(restore.status).toBe(200);
    expect(
      h.db
        .prepare(
          `SELECT enabled, paused_by FROM routines
           WHERE json_valid(config_json) = 1
             AND json_extract(config_json, '$.board_id') = 'brd_http'
             AND json_extract(config_json, '$.app_action_id') = 'daily'`,
        )
        .get(),
    ).toEqual({ enabled: 1, paused_by: null });
  });

  it('serves Goal workspace commit/conflict/files/rollback/save-to-collection and Day-0 reset cleans workspace data', async () => {
    const h = createRouteServer();
    cleanupFn = h.cleanup;
    h.db
      .prepare(
        `INSERT INTO goals (id, kind, parent_id, title, status, thread_id, created_at, updated_at)
         VALUES ('gol_http', 'goal', NULL, 'HTTP 目标', 'active', 'thread_main', ?, ?)`,
      )
      .run(NOW, NOW);
    const commit1 = await h.app.request('/api/goals/gol_http/workspace/commit', {
      method: 'POST',
      headers: h.headers,
      body: JSON.stringify({
        base_rev: 0,
        message_md: 'initial',
        changes: [{ path: 'docs/a.md', content: 'hello goal' }],
      }),
    });
    expect(commit1.status).toBe(200);
    const committed = (await commit1.json()) as {
      ok: boolean;
      head_rev: number;
      files: Array<{ path: string; sha256: string; bytes: number }>;
    };
    expect(committed.ok).toBe(true);
    expect(committed.head_rev).toBe(1);
    expect(committed.files).toHaveLength(1);

    const conflict = await h.app.request('/api/goals/gol_http/workspace/commit', {
      method: 'POST',
      headers: h.headers,
      body: JSON.stringify({
        base_rev: 0,
        changes: [{ path: 'docs/a.md', content: 'stale' }],
      }),
    });
    expect(conflict.status).toBe(409);
    const conflictBody = (await conflict.json()) as {
      ok: boolean;
      code: string;
      diff: { non_empty: boolean; entries: unknown[] };
    };
    expect(conflictBody).toMatchObject({
      ok: false,
      code: 'goal_commit_conflict',
      diff: { non_empty: true },
    });
    expect(conflictBody.diff.entries.length).toBeGreaterThan(0);

    const files = await h.app.request('/api/goals/gol_http/workspace/files?rev=1', {
      headers: h.headers,
    });
    expect(files.status).toBe(200);
    const filesBody = (await files.json()) as {
      files: Array<{ path: string; download_url: string; sha256: string }>;
    };
    expect(filesBody.files[0]).toMatchObject({ path: 'docs/a.md' });
    expect(filesBody.files[0]!.download_url).toContain('/workspace/file');
    expect(filesBody.files[0]!.download_url).toContain('download=1');

    const file = await h.app.request(
      `/api/goals/gol_http/workspace/file?path=docs%2Fa.md&rev=1&download=1`,
      { headers: h.headers },
    );
    expect(file.status).toBe(200);
    expect(file.headers.get('x-ailora-sha256')).toBe(filesBody.files[0]!.sha256);
    expect(file.headers.get('content-disposition')).toContain('attachment');
    expect(await file.text()).toBe('hello goal');

    const diff = await h.app.request('/api/goals/gol_http/workspace/diff?from=0&to=1', {
      headers: h.headers,
    });
    expect(diff.status).toBe(200);
    expect((await diff.json()) as { added: number }).toMatchObject({ added: 1, non_empty: true });

    const saved = await h.app.request('/api/goals/gol_http/workspace/save-to-collection', {
      method: 'POST',
      headers: h.headers,
      body: JSON.stringify({ path: 'docs/a.md', rev: 1 }),
    });
    expect(saved.status).toBe(201);
    const savedItem = (await saved.json()) as {
      id: string;
      tags_json: string;
      storage_path: string;
    };
    expect(savedItem.tags_json).toContain('source:goal:gol_http');
    expect(existsSync(join(h.dir, savedItem.storage_path))).toBe(true);

    const workspace = await h.app.request('/api/goals/gol_http/workspace', { headers: h.headers });
    const wsBody = (await workspace.json()) as {
      head_rev: number;
      workspace_thread_id: string;
      revisions: Array<{ rev: number }>;
      latest_conflict: {
        base_rev: number;
        head_rev: number;
        attempted_paths: string[];
        diff_entries: number;
      } | null;
    };
    expect(wsBody.workspace_thread_id).toMatch(/^thr_ws_/);
    expect(wsBody.revisions.map((rev) => rev.rev)).toEqual([1]);
    expect(wsBody.latest_conflict).toMatchObject({
      base_rev: 0,
      head_rev: 1,
      attempted_paths: ['docs/a.md'],
      diff_entries: 1,
    });

    const rollback = await h.app.request('/api/goals/gol_http/workspace/rollback', {
      method: 'POST',
      headers: h.headers,
      body: JSON.stringify({ rev: 0 }),
    });
    expect(rollback.status).toBe(200);
    expect((await rollback.json()) as { head_rev: number }).toMatchObject({ head_rev: 0 });
    const history = await h.app.request('/api/goals/gol_http/workspace/revisions', {
      headers: h.headers,
    });
    expect(((await history.json()) as { items: unknown[] }).items).toHaveLength(1);

    // Seed workspace spill blob then Day-0 reset removes DB state and disk trees.
    const spill = putAppKv(h.db, h.dir, {
      ownerKind: 'goal',
      ownerId: 'gol_http',
      key: 'big',
      valueJson: JSON.stringify({ data: 'r'.repeat(140 * 1024) }),
      updatedAt: NOW,
    });
    expect(spill.ok).toBe(true);
    expect(existsSync(join(h.dir, 'data', 'goals', 'gol_http', 'blobs'))).toBe(true);
    expect(existsSync(join(h.dir, 'data', 'workspaces', 'goal', 'gol_http', 'blobs'))).toBe(true);

    const reset = await h.app.request('/api/system/reset', {
      method: 'POST',
      headers: h.headers,
      body: JSON.stringify({ confirm: 'RESET', keep_models: true, keep_vault: true }),
    });
    expect(reset.status).toBe(200);
    expect(h.db.prepare('SELECT COUNT(*) AS cnt FROM app_kv').get()).toEqual({ cnt: 0 });
    expect(h.db.prepare('SELECT COUNT(*) AS cnt FROM goals').get()).toEqual({ cnt: 0 });
    expect(h.db.prepare('SELECT COUNT(*) AS cnt FROM goal_workspaces').get()).toEqual({ cnt: 0 });
    expect(h.db.prepare('SELECT COUNT(*) AS cnt FROM goal_files').get()).toEqual({ cnt: 0 });
    expect(
      h.db.prepare("SELECT COUNT(*) AS cnt FROM threads WHERE kind = 'workspace'").get(),
    ).toEqual({ cnt: 0 });
    expect(existsSync(join(h.dir, 'data', 'goals'))).toBe(false);
    expect(existsSync(join(h.dir, 'data', 'workspaces'))).toBe(false);
  });

  it('serves workspace files with sandbox CSP, nosniff, forced attachment for active types, and download links', async () => {
    const h = createRouteServer();
    cleanupFn = h.cleanup;
    h.db
      .prepare(
        `INSERT INTO goals (id, kind, parent_id, title, status, thread_id, created_at, updated_at)
         VALUES ('gol_files', 'goal', NULL, '文件目标', 'active', 'thread_main', ?, ?)`,
      )
      .run(NOW, NOW);
    const commit = await h.app.request('/api/goals/gol_files/workspace/commit', {
      method: 'POST',
      headers: h.headers,
      body: JSON.stringify({
        base_rev: 0,
        changes: [
          { path: 'docs/evil.html', content: '<script>alert(1)</script>' },
          { path: 'docs/page.xhtml', content: '<html xmlns="http://www.w3.org/1999/xhtml"/>' },
          { path: 'assets/icon.svg', content: '<svg onload="alert(1)"></svg>' },
          { path: 'docs/note.md', content: '# note' },
          { path: 'docs/plain.txt', content: 'plain' },
        ],
      }),
    });
    expect(commit.status).toBe(200);
    const files = await h.app.request('/api/goals/gol_files/workspace/files?rev=1', {
      headers: h.headers,
    });
    expect(files.status).toBe(200);
    const filesBody = (await files.json()) as {
      files: Array<{ path: string; download_url: string }>;
    };
    for (const file of filesBody.files) {
      expect(file.download_url).toContain('/workspace/file?');
      expect(file.download_url).toContain('download=1');
    }

    for (const path of ['docs/evil.html', 'docs/page.xhtml', 'assets/icon.svg']) {
      const res = await h.app.request(
        `/api/goals/gol_files/workspace/file?path=${encodeURIComponent(path)}&rev=1`,
        { headers: h.headers },
      );
      expect(res.status, path).toBe(200);
      expect(res.headers.get('content-security-policy'), path).toBe(
        "sandbox; default-src 'none'; form-action 'none'; frame-ancestors 'none'",
      );
      expect(res.headers.get('x-content-type-options'), path).toBe('nosniff');
      expect(res.headers.get('content-disposition'), path).toContain('attachment');
      if (path.endsWith('.xhtml')) {
        expect(res.headers.get('content-type')).toBe('application/xhtml+xml; charset=utf-8');
      }
      await res.arrayBuffer();
    }

    for (const badRev of ['abc', '-1', '1.5', '999999999999999999999']) {
      const badList = await h.app.request(`/api/goals/gol_files/workspace/files?rev=${badRev}`, {
        headers: h.headers,
      });
      expect(badList.status, badRev).toBe(400);
      const badFile = await h.app.request(
        `/api/goals/gol_files/workspace/file?path=docs%2Fnote.md&rev=${badRev}`,
        { headers: h.headers },
      );
      expect(badFile.status, badRev).toBe(400);
      const badDiffFrom = await h.app.request(
        `/api/goals/gol_files/workspace/diff?from=${badRev}&to=1`,
        { headers: h.headers },
      );
      expect(badDiffFrom.status, badRev).toBe(400);
      const badDiffTo = await h.app.request(
        `/api/goals/gol_files/workspace/diff?from=0&to=${badRev}`,
        { headers: h.headers },
      );
      expect(badDiffTo.status, badRev).toBe(400);
    }

    const markdown = await h.app.request(
      '/api/goals/gol_files/workspace/file?path=docs%2Fnote.md&rev=1',
      { headers: h.headers },
    );
    expect(markdown.status).toBe(200);
    expect(markdown.headers.get('content-security-policy')).toBe(
      "sandbox; default-src 'none'; form-action 'none'; frame-ancestors 'none'",
    );
    expect(markdown.headers.get('x-content-type-options')).toBe('nosniff');
    expect(await markdown.text()).toBe('# note');

    const download = await h.app.request(
      '/api/goals/gol_files/workspace/file?path=docs%2Fplain.txt&rev=1&download=1',
      { headers: h.headers },
    );
    expect(download.status).toBe(200);
    expect(download.headers.get('content-disposition')).toContain('attachment');
    expect(download.headers.get('content-security-policy')).toBe(
      "sandbox; default-src 'none'; form-action 'none'; frame-ancestors 'none'",
    );
    expect(download.headers.get('x-content-type-options')).toBe('nosniff');
    expect(await download.text()).toBe('plain');
  });

  it('preserves overflow state on actions PATCH and returns hydrated promoted boards without empty state', async () => {
    const h = createRouteServer();
    cleanupFn = h.cleanup;
    const overflowConfig =
      '{"html":"<p>overflow app</p>","state":{"big":9.0e+999},"custom_field":{"keep":true}}';
    h.db
      .prepare(
        `INSERT INTO boards (
         id, slug, title, icon, kind, pinned_to_rail, sort_order, config_json, created_at, updated_at
       ) VALUES ('brd_overflow', 'overflow-app', '溢出应用', 'layout-grid', 'html_app', 1, 0, ?, ?, ?)`,
      )
      .run(overflowConfig, NOW, NOW);
    const actions = [
      {
        id: 'run_now',
        label: '立即运行',
        kind: 'task',
        trigger: 'click',
        required_approval_class: 'none',
      },
    ];
    const patched = await h.app.request('/api/boards/brd_overflow', {
      method: 'PATCH',
      headers: h.headers,
      body: JSON.stringify({ actions }),
    });
    expect(patched.status).toBe(200);
    const stored = h.db
      .prepare("SELECT config_json FROM boards WHERE id = 'brd_overflow'")
      .get() as { config_json: string };
    expect(stored.config_json).toContain('"big":9.0e+999');
    expect(stored.config_json).toContain('"custom_field":{"keep":true}');
    const parsed = parseJsonPreservingOverflow(stored.config_json);
    expect(parsed.ok).toBe(true);
    const storedCfg = parsed.value as {
      state: Record<string, unknown>;
      actions: Array<{ id: string }>;
    };
    expect(stringifyJsonPreservingOverflow(storedCfg.state['big'])).toBe('9.0e+999');
    expect(storedCfg.actions).toEqual(actions);

    mkdirSync(join(h.dir, 'library'), { recursive: true });
    const seedLibraryItem = (id: string, title: string) => {
      writeFileSync(
        join(h.dir, 'library', `${id}.html`),
        '<style>body{color:#26221d}</style><main><h1>Promoted</h1></main>',
        'utf8',
      );
      h.db
        .prepare(
          `INSERT INTO library_items (id, title, artifact_kind, mime_type, storage_path, content_hash, bytes, created_at)
           VALUES (?, ?, 'html_preview', 'text/html', ?, 'hash', 10, ?)`,
        )
        .run(id, title, `library/${id}.html`, NOW);
    };
    seedLibraryItem('lib_existing', '已有应用');
    h.db
      .prepare(
        `INSERT INTO boards (
         id, slug, title, icon, kind, pinned_to_rail, sort_order, entry_library_item_id,
         config_json, created_at, updated_at
       ) VALUES ('brd_existing', 'existing-app', '已有应用', 'layout-grid', 'html_app', 0, 1, 'lib_existing', ?, ?, ?)`,
      )
      .run(
        JSON.stringify({
          html: '<p>old</p>',
          state: { legacy: 'frozen archive' },
        }),
        NOW,
        NOW,
      );
    const liveState = putAppKv(h.db, h.dir, {
      ownerKind: 'board',
      ownerId: 'brd_existing',
      key: 'live',
      value: { fresh: true },
      updatedAt: NOW,
    });
    expect(liveState.ok).toBe(true);
    const promotedExisting = await h.app.request('/api/library/lib_existing/promote-board', {
      method: 'POST',
      headers: h.headers,
      body: '{}',
    });
    expect(promotedExisting.status).toBe(200);
    const promotedExistingBody = (await promotedExisting.json()) as { config_json: string };
    const promotedParsed = JSON.parse(promotedExistingBody.config_json) as {
      state: Record<string, unknown>;
    };
    expect(promotedParsed.state).toEqual({ live: { fresh: true } });

    seedLibraryItem('lib_new', '全新应用');
    const promotedNew = await h.app.request('/api/library/lib_new/promote-board', {
      method: 'POST',
      headers: h.headers,
      body: '{}',
    });
    expect(promotedNew.status).toBe(201);
    const promotedNewBody = (await promotedNew.json()) as { id: string; config_json: string };
    expect(JSON.parse(promotedNewBody.config_json)).toMatchObject({ state: {} });
    const newBoardRow = h.db
      .prepare('SELECT config_json FROM boards WHERE id = ?')
      .get(promotedNewBody.id) as { config_json: string };
    const newCfg = JSON.parse(newBoardRow.config_json) as Record<string, unknown>;
    expect(newCfg).not.toHaveProperty('state');
    expect(
      h.db
        .prepare("SELECT COUNT(*) AS cnt FROM app_kv WHERE owner_kind = 'board' AND owner_id = ?")
        .get(promotedNewBody.id),
    ).toEqual({ cnt: 0 });
  });

  it('preserves overflow legacy state and custom fields when promote-board updates app_icon', async () => {
    const h = createRouteServer();
    cleanupFn = h.cleanup;
    mkdirSync(join(h.dir, 'library'), { recursive: true });
    writeFileSync(
      join(h.dir, 'library', 'lib_promote_overflow.html'),
      '<style>body{color:#26221d}</style><main><h1>Overflow</h1></main>',
      'utf8',
    );
    h.db
      .prepare(
        `INSERT INTO library_items (id, title, artifact_kind, mime_type, storage_path, content_hash, bytes, created_at)
         VALUES ('lib_promote_overflow', '溢出应用', 'html_preview', 'text/html', 'library/lib_promote_overflow.html', 'hash', 10, ?)`,
      )
      .run(NOW);
    const rawConfig =
      '{"html":"<p>frozen</p>","state":{"big":9.0e+999},"custom_field":{"keep":true}}';
    h.db
      .prepare(
        `INSERT INTO boards (
         id, slug, title, icon, kind, pinned_to_rail, sort_order, entry_library_item_id,
         config_json, created_at, updated_at
       ) VALUES ('brd_promote_overflow', 'promote-overflow', '溢出应用', 'layout-grid', 'html_app', 0, 0, 'lib_promote_overflow', ?, ?, ?)`,
      )
      .run(rawConfig, NOW, NOW);
    const promoted = await h.app.request('/api/library/lib_promote_overflow/promote-board', {
      method: 'POST',
      headers: h.headers,
      body: JSON.stringify({
        app_icon: { glyph: 'scroll', tone: 'ochre', finish: 'paper' },
      }),
    });
    expect(promoted.status).toBe(200);
    const row = h.db
      .prepare("SELECT config_json FROM boards WHERE id = 'brd_promote_overflow'")
      .get() as { config_json: string };
    expect(row.config_json).toContain('"big":9.0e+999');
    expect(row.config_json).toContain('"custom_field":{"keep":true}');
    expect(row.config_json).toContain('"html":"<p>frozen</p>"');
    const parsed = parseJsonPreservingOverflow(row.config_json);
    expect(parsed.ok).toBe(true);
    const cfg = parsed.value as {
      state: Record<string, unknown>;
      app_icon: { glyph: string };
    };
    expect(stringifyJsonPreservingOverflow(cfg.state['big'])).toBe('9.0e+999');
    expect(cfg.app_icon).toEqual({ glyph: 'scroll', tone: 'ochre', finish: 'paper' });
  });

  it('preserves a trashed App entry item while its workspace has active runs during trash empty', async () => {
    const h = createRouteServer();
    cleanupFn = h.cleanup;
    const ws = 'thr_ws_trash_board';
    h.db
      .prepare(
        `INSERT INTO threads (id, kind, title, pinned, created_at, updated_at)
         VALUES (?, 'workspace', '应用工作区', 0, ?, ?)`,
      )
      .run(ws, NOW, NOW);
    mkdirSync(join(h.dir, 'library'), { recursive: true });
    const entryFile = join(h.dir, 'library', 'brd_trash.html');
    const freeFile = join(h.dir, 'library', 'free.txt');
    writeFileSync(entryFile, '<p>entry</p>');
    writeFileSync(freeFile, 'free');
    h.db
      .prepare(
        `INSERT INTO library_items (
          id, title, artifact_kind, mime_type, storage_path, content_hash, bytes, created_at, deleted_at
        ) VALUES
          ('lib_board_entry', '入口', 'file', 'text/html', 'library/brd_trash.html', 'h', 12, ?, ?),
          ('lib_free', '独立', 'file', 'text/plain', 'library/free.txt', 'h2', 4, ?, ?)`,
      )
      .run(NOW, NOW, NOW, NOW);
    h.db
      .prepare(
        `INSERT INTO boards (
          id, slug, title, icon, kind, pinned_to_rail, sort_order, entry_library_item_id,
          config_json, created_at, updated_at, deleted_at, workspace_thread_id
        ) VALUES ('brd_trash', 'trash-app', '回收站应用', 'check', 'html_app', 0, 0,
                  'lib_board_entry', '{"html":"<p>x</p>"}', ?, ?, ?, ?)`,
      )
      .run(NOW, NOW, NOW, ws);
    h.db
      .prepare(
        `INSERT INTO runs (
          id, thread_id, idempotency_key, trace_id, title, mode, status, created_at, updated_at
        ) VALUES ('run_trash_active', ?, 'idem_trash_active', 'tr_trash', '活动运行', 'react',
                  'running', ?, ?)`,
      )
      .run(ws, NOW, NOW);

    const first = await h.app.request('/api/library/trash/empty', {
      method: 'POST',
      headers: h.headers,
    });
    expect(first.status).toBe(200);
    expect(await first.json()).toMatchObject({ ok: true, purged: 1 });
    expect(h.db.prepare("SELECT id FROM boards WHERE id = 'brd_trash'").get()).toEqual({
      id: 'brd_trash',
    });
    expect(h.db.prepare("SELECT id FROM library_items WHERE id = 'lib_board_entry'").get()).toEqual(
      { id: 'lib_board_entry' },
    );
    expect(
      h.db.prepare("SELECT id FROM library_items WHERE id = 'lib_free'").get(),
    ).toBeUndefined();
    expect(existsSync(entryFile)).toBe(true);
    expect(existsSync(freeFile)).toBe(false);

    h.db.prepare("UPDATE runs SET status = 'completed' WHERE id = 'run_trash_active'").run();
    const second = await h.app.request('/api/library/trash/empty', {
      method: 'POST',
      headers: h.headers,
    });
    expect(second.status).toBe(200);
    expect(await second.json()).toMatchObject({ ok: true, purged: 2 });
    expect(h.db.prepare("SELECT id FROM boards WHERE id = 'brd_trash'").get()).toBeUndefined();
    expect(
      h.db.prepare("SELECT id FROM library_items WHERE id = 'lib_board_entry'").get(),
    ).toBeUndefined();
    expect(existsSync(entryFile)).toBe(false);
  });

  it('rolls back trash empty when workspace cleanup fails unexpectedly instead of swallowing the error', async () => {
    const h = createRouteServer();
    cleanupFn = h.cleanup;
    const ws = 'thr_ws_trash_fail';
    h.db
      .prepare(
        `INSERT INTO threads (id, kind, title, pinned, created_at, updated_at)
         VALUES (?, 'workspace', '失败应用工作区', 0, ?, ?)`,
      )
      .run(ws, NOW, NOW);
    h.db
      .prepare(
        `INSERT INTO boards (
           id, slug, title, icon, kind, pinned_to_rail, sort_order, config_json,
           created_at, updated_at, deleted_at, workspace_thread_id
         ) VALUES ('brd_trash_fail', 'trash-fail', '回收站失败应用', 'check', 'html_app', 0, 0,
                   '{}', ?, ?, ?, ?)`,
      )
      .run(NOW, NOW, NOW, ws);
    h.db
      .prepare(
        `INSERT INTO app_kv (owner_kind, owner_id, key, value_json, data_class, bytes, version, updated_at)
         VALUES ('board', 'brd_trash_fail', 'keep', '{}', 'user_data', 2, 1, ?)`,
      )
      .run(NOW);
    h.db.exec(
      `CREATE TRIGGER fail_trash_board_delete BEFORE DELETE ON boards
       WHEN OLD.id = 'brd_trash_fail'
       BEGIN SELECT RAISE(ABORT, 'forced trash delete failure'); END;`,
    );
    const res = await h.app.request('/api/library/trash/empty', {
      method: 'POST',
      headers: h.headers,
    });
    expect(res.status).toBe(500);
    expect(h.db.prepare("SELECT id FROM boards WHERE id = 'brd_trash_fail'").get()).toEqual({
      id: 'brd_trash_fail',
    });
    expect(h.db.prepare('SELECT id FROM threads WHERE id = ?').get(ws)).toEqual({ id: ws });
    expect(
      h.db.prepare("SELECT COUNT(*) AS cnt FROM app_kv WHERE owner_id = 'brd_trash_fail'").get(),
    ).toEqual({ cnt: 1 });
  });

  it('accepts app_kv HTTP values above the former 16 MiB transport cap and spills them', async () => {
    const h = createRouteServer();
    cleanupFn = h.cleanup;
    const createBoard = await h.app.request('/api/boards', {
      method: 'POST',
      headers: h.headers,
      body: JSON.stringify({
        schema_version: '1.0',
        id: 'brd_big',
        slug: 'big-app',
        title: '大值应用',
        icon: 'check',
        kind: 'html_app',
        pinned_to_rail: true,
        entry_path: 'library/big-app.html',
      }),
    });
    expect(createBoard.status).toBe(201);
    const huge = JSON.stringify({ blob: 'h'.repeat(16 * 1024 * 1024) });
    expect(Buffer.byteLength(huge, 'utf8')).toBeGreaterThan(16 * 1024 * 1024);
    const put = await h.app.request('/api/boards/brd_big/kv/big', {
      method: 'PUT',
      headers: h.headers,
      body: JSON.stringify({ value_json: huge, data_class: 'telemetry_snapshot' }),
    });
    expect(put.status).toBe(201);
    const row = h.db
      .prepare(
        "SELECT value_json, data_class, bytes FROM app_kv WHERE owner_kind = 'board' AND owner_id = 'brd_big' AND key = 'big'",
      )
      .get() as { value_json: string; data_class: string; bytes: number };
    expect(row.data_class).toBe('telemetry_snapshot');
    expect(row.bytes).toBe(Buffer.byteLength(huge, 'utf8'));
    const pointer = JSON.parse(row.value_json) as {
      __ailora_app_kv_spill__: number;
      sha256: string;
    };
    expect(pointer.__ailora_app_kv_spill__).toBe(1);
    expect(pointer.sha256).toBe(createHash('sha256').update(huge, 'utf8').digest('hex'));
    expect(
      existsSync(join(h.dir, 'data', 'workspaces', 'board', 'brd_big', 'blobs', pointer.sha256)),
    ).toBe(true);
  }, 30_000);

  it('persists board app_icon on POST/PATCH/promote and rejects invalid specs without mutation', async () => {
    const h = createRouteServer();
    cleanupFn = h.cleanup;
    const icon = { glyph: 'scroll', tone: 'ochre', finish: 'paper' };
    const created = await h.app.request('/api/boards', {
      method: 'POST',
      headers: h.headers,
      body: JSON.stringify({
        schema_version: '1.0',
        id: 'brd_icon_http',
        slug: 'icon-http',
        title: '图标应用',
        icon: 'check',
        app_icon: icon,
        kind: 'html_app',
        pinned_to_rail: true,
        entry_path: 'library/icon-http.html',
      }),
    });
    expect(created.status).toBe(201);
    const createdBody = (await created.json()) as { config_json: string };
    expect(JSON.parse(createdBody.config_json).app_icon).toEqual(icon);

    const patched = await h.app.request('/api/boards/brd_icon_http', {
      method: 'PATCH',
      headers: h.headers,
      body: JSON.stringify({
        app_icon: { glyph: 'book', tone: 'celadon', finish: 'matte', asset_id: 'lib_ok_1' },
      }),
    });
    expect(patched.status).toBe(200);
    const patchedBody = (await patched.json()) as { config_json: string };
    expect(JSON.parse(patchedBody.config_json).app_icon).toEqual({
      glyph: 'book',
      tone: 'celadon',
      finish: 'matte',
      asset_id: 'lib_ok_1',
    });

    const beforeInvalid = (
      h.db.prepare("SELECT config_json FROM boards WHERE id = 'brd_icon_http'").get() as {
        config_json: string;
      }
    ).config_json;
    for (const bad of [
      { glyph: 'invalid_glyph', tone: 'celadon', finish: 'matte' },
      { glyph: 'book', tone: 'neon', finish: 'matte' },
      { glyph: 'book', tone: 'celadon', finish: 'glass' },
      { glyph: 'book', tone: 'celadon', finish: 'matte', asset_id: '/etc/passwd' },
      { glyph: 'book', tone: 'celadon', finish: 'matte', unknown: 1 },
    ]) {
      const rejected = await h.app.request('/api/boards/brd_icon_http', {
        method: 'PATCH',
        headers: h.headers,
        body: JSON.stringify({ app_icon: bad }),
      });
      expect(rejected.status).toBe(400);
    }
    expect(
      (
        h.db.prepare("SELECT config_json FROM boards WHERE id = 'brd_icon_http'").get() as {
          config_json: string;
        }
      ).config_json,
    ).toBe(beforeInvalid);

    mkdirSync(join(h.dir, 'library'), { recursive: true });
    writeFileSync(join(h.dir, 'library', 'lib_promote_icon.html'), '<p>promote</p>', 'utf8');
    h.db
      .prepare(
        `INSERT INTO library_items (id, title, artifact_kind, mime_type, storage_path, content_hash, bytes, created_at)
         VALUES ('lib_promote_icon', '待提升', 'html_preview', 'text/html', 'library/lib_promote_icon.html', 'h', 8, ?)`,
      )
      .run(NOW);
    const promoted = await h.app.request('/api/library/lib_promote_icon/promote-board', {
      method: 'POST',
      headers: h.headers,
      body: JSON.stringify({ app_icon: { glyph: 'mountain', tone: 'forest', finish: 'paper' } }),
    });
    expect(promoted.status).toBe(201);
    const promotedBody = (await promoted.json()) as { config_json: string };
    expect(JSON.parse(promotedBody.config_json).app_icon).toEqual({
      glyph: 'mountain',
      tone: 'forest',
      finish: 'paper',
    });

    const cleared = await h.app.request('/api/boards/brd_icon_http', {
      method: 'PATCH',
      headers: h.headers,
      body: JSON.stringify({ app_icon: null }),
    });
    expect(cleared.status).toBe(200);
    const clearedBody = (await cleared.json()) as { config_json: string };
    expect(JSON.parse(clearedBody.config_json)).not.toHaveProperty('app_icon');
  });
});

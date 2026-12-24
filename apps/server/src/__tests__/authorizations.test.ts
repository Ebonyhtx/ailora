import { describe, expect, it } from 'vitest';
import { AiloraError } from '@ailora/protocol';
import {
  AutonomyGrantStore,
  ConnectorPolicyStore,
  PreapprovalStore,
  listActiveAuthorizations,
  revokeAuthorization,
} from '../approval/index.js';
import { openAiloraDatabase, runMigrations } from '../db/index.js';
import { RunStore } from '../orchestrator/index.js';

const T0 = Date.parse('2026-12-17T10:00:00.000Z');
const NOW_ISO = new Date(T0).toISOString();
const FUTURE_ISO = new Date(T0 + 24 * 60 * 60 * 1000).toISOString();

function setup() {
  const db = openAiloraDatabase({ dbPath: ':memory:' });
  runMigrations(db);
  db.prepare(
    `INSERT INTO devices (id, name, platform, public_key, token_hash, last_seen_at, created_at)
     VALUES ('dev_test', 'Test Device', 'web', 'pub', 'hash_dev_test', ?, ?)`,
  ).run(NOW_ISO, NOW_ISO);
  return db;
}

describe('ADR-0053 connector policy honesty and unified authorization view', () => {
  it('keeps browser tri-state but only allows deny policy for other connectors', () => {
    const db = setup();
    try {
      const policies = new ConnectorPolicyStore(db);
      expect(policies.get('http')).toBe('ask');
      expect(policies.get('browser')).toBe('ask');
      expect(policies.set('browser', { mode: 'allow' }, 'dev_test', NOW_ISO).mode).toBe('allow');
      expect(policies.set('browser', { mode: 'ask' }, 'dev_test', NOW_ISO).mode).toBe('ask');
      expect(policies.set('http', { mode: 'deny' }, 'dev_test', NOW_ISO).mode).toBe('deny');
      expect(policies.get('http')).toBe('deny');
      expect(() => policies.set('http', { mode: 'allow' }, 'dev_test', NOW_ISO)).toThrowError(
        /only supports the deny policy/,
      );
      expect(() => policies.set('mcp:srv1', { mode: 'ask' }, 'dev_test', NOW_ISO)).toThrowError(
        /only supports the deny policy/,
      );
      // Legacy allow/ask rows for non-browser connectors never read back as effective allow.
      db.prepare(
        `INSERT INTO connector_policies (connector, mode, updated_by, updated_at)
         VALUES ('mcp:legacy', 'allow', 'dev_test', ?)`,
      ).run(NOW_ISO);
      expect(policies.get('mcp:legacy')).toBe('ask');
      expect(policies.getRecord('mcp:legacy').mode).toBe('ask');
      expect(policies.list().find((row) => row.connector === 'mcp:legacy')?.mode).toBe('ask');
      expect(policies.list().find((row) => row.connector === 'browser')?.mode).toBe('ask');
    } finally {
      db.close();
    }
  });

  it('lists active unified autonomy grants, excludes payment pre-approvals, and revokes grants by id', () => {
    const db = setup();
    try {
      const grants = new AutonomyGrantStore(db);
      const paymentStore = new PreapprovalStore(db);
      const readGrant = grants.createGrant({
        spec: {
          kind: 'read_source',
          scope: { connector: 'http', destinations: ['example.com'] },
          constraints: {},
        },
        sourceKind: 'approval_remember',
        sourceRef: 'apr_read',
        actorDeviceId: 'dev_test',
        nowMs: T0,
      }).grant;
      const packageGrant = grants.createGrant({
        spec: {
          kind: 'package_set',
          scope: {
            project_key: '',
            package_identity: 'package:pnpm:left-pad@0123456789abcdef0123456789abcdef',
          },
          constraints: {},
        },
        sourceKind: 'approval_remember',
        sourceRef: 'apr_pkg',
        actorDeviceId: 'dev_test',
        nowMs: T0,
      }).grant;
      expect(() =>
        paymentStore.create(
          {
            connector: 'http',
            destination: 'routine.example',
            use_case: 'worker_web_fetch',
            currency: 'USD',
            constraints: {},
            expires_at: FUTURE_ISO,
          },
          'dev_test',
          T0,
        ),
      ).toThrowError(/Only payment range pre-approvals/);
      paymentStore.create(
        {
          connector: 'browser',
          destination: 'shop.example.com',
          use_case: 'browser_purchase',
          merchant: 'Bookshop',
          max_amount_usd: 20,
          currency: 'USD',
          constraints: {},
          expires_at: new Date(T0 + 10 * 60 * 1000).toISOString(),
        },
        'dev_test',
        T0,
      );

      const run = new RunStore(db).spawnRun(
        {
          schema_version: '1.0',
          idempotency_key: 'auth:run:1',
          trace_id: 'tr_auth_run',
          thread_id: 'thread_main',
          session_key: 'ailora:web:thread_main',
          title: '授权测试任务',
          intent: '授权测试',
          acceptance_criteria: [],
          mode: 'react',
          credential_scope: [],
          constraints: {
            max_rounds: 4,
            max_cost_usd: 0.5,
            timeout_ms: 60_000,
            durability: 'async',
          },
          input_refs: [],
        },
        NOW_ISO,
      ).run;
      const siteGrant = grants.createGrant({
        spec: {
          kind: 'site',
          scope: { connector: 'browser', origin: 'https://shop.example.com' },
          constraints: { run_id: run.id, legacy_action_class: 'click' },
        },
        sourceKind: 'approval_remember',
        sourceRef: 'apr_site',
        actorDeviceId: 'dev_test',
        nowMs: T0,
        expiresAt: new Date(T0 + 24 * 60 * 60 * 1000).toISOString(),
      }).grant;
      const limitedGrant = grants.createGrant({
        spec: {
          kind: 'read_source',
          scope: { connector: 'http', destinations: ['limited.example'] },
          constraints: {},
        },
        sourceKind: 'approval_remember',
        sourceRef: 'apr_limited',
        actorDeviceId: 'dev_test',
        nowMs: T0,
        expiresAt: new Date(T0 + 60_000).toISOString(),
        maxActions: 1,
      }).grant;
      const exhausted = grants.consumeMatch({
        capability: 'read_source',
        connector: 'http',
        use_case: 'worker_web_fetch',
        destination: 'limited.example',
        run_id: 'run_consume',
        task_id: 'run_consume',
        detail: { destinations: ['limited.example'] },
        nowMs: T0 + 1000,
      });
      expect(exhausted?.id).toBe(limitedGrant.id);

      const items = listActiveAuthorizations(db, { nowMs: T0 + 2000 });
      expect(items.map((item) => item.id)).toEqual(
        expect.arrayContaining([readGrant.id, packageGrant.id, siteGrant.id]),
      );
      expect(items.some((item) => (item as { kind: string }).kind === 'preapproval')).toBe(false);
      expect(items.some((item) => item.id === limitedGrant.id)).toBe(false);
      expect(items.some((item) => item.id === exhausted!.id)).toBe(false);
      const readEntry = items.find((item) => item.id === readGrant.id)!;
      expect(readEntry).toMatchObject({
        kind: 'read_source',
        title_zh: '只读 · example.com',
        routine_id: null,
        expires_at: null,
      });
      const packageEntry = items.find((item) => item.id === packageGrant.id)!;
      expect(packageEntry.kind).toBe('package_set');
      expect(packageEntry.title_zh).toContain('依赖');
      const siteEntry = items.find((item) => item.id === siteGrant.id)!;
      expect(siteEntry).toMatchObject({
        kind: 'site',
        run_id: run.id,
        detail_zh: '只在这次任务里有效',
      });
      expect(siteEntry.title_zh).toBe('网站 · shop.example.com（操作页面）');

      // A run-scoped site grant disappears once its task reaches a terminal state.
      db.prepare("UPDATE runs SET status = 'completed' WHERE id = ?").run(run.id);
      const afterRunDone = listActiveAuthorizations(db, { nowMs: T0 + 3000 });
      expect(afterRunDone.map((item) => item.id)).not.toContain(siteGrant.id);
      expect(afterRunDone.map((item) => item.id)).toContain(readGrant.id);

      const revoked = revokeAuthorization({
        db,
        id: readGrant.id,
        actor: 'dev_test',
        nowMs: T0 + 4000,
      });
      expect(revoked).toMatchObject({ ok: true, id: readGrant.id, kind: 'autonomy_grant' });
      const remaining = listActiveAuthorizations(db, { nowMs: T0 + 5000 }).map((item) => item.id);
      expect(remaining).not.toContain(readGrant.id);
      expect(remaining).toContain(packageGrant.id);

      let missing: AiloraError | null = null;
      try {
        revokeAuthorization({ db, id: 'auth_missing', actor: 'dev_test', nowMs: T0 });
      } catch (err) {
        missing = err as AiloraError;
      }
      expect(missing?.code).toBe('ERR_NOT_FOUND');
    } finally {
      db.close();
    }
  });

  it('renders runner-workspace project grants with human project and device names', () => {
    const db = setup();
    try {
      db.prepare(
        `INSERT INTO runner_devices (
           id, display_name, token_hash, profiles_json, allowed_workspaces_json,
           capabilities_json, paired_at, last_seen_at, revoked_at, created_at
         ) VALUES ('rnr_book', '书房笔记本', ?, '[]', ?, '{}', ?, ?, NULL, ?)`,
      ).run('a'.repeat(64), JSON.stringify(['D:\\work\\ailora-book']), NOW_ISO, NOW_ISO, NOW_ISO);
      const grants = new AutonomyGrantStore(db);
      const runnerGrant = grants.createGrant({
        spec: {
          kind: 'project',
          scope: {
            target_kind: 'runner_workspace',
            runner_device_id: 'rnr_book',
            workspace_path: 'D:\\work\\ailora-book',
          },
          constraints: {},
        },
        sourceKind: 'approval_remember',
        sourceRef: 'apr_runner',
        actorDeviceId: 'dev_test',
        nowMs: T0,
      }).grant;
      const items = listActiveAuthorizations(db, { nowMs: T0 + 1000 });
      const entry = items.find((item) => item.id === runnerGrant.id)!;
      expect(entry).toMatchObject({
        kind: 'project',
        title_zh: '项目：ailora-book（设备 书房笔记本）',
        title_en: 'Project: ailora-book (device 书房笔记本)',
        detail_zh: '路径：D:\\work\\ailora-book',
      });
      expect(
        `${entry.title_zh} ${entry.title_en} ${entry.detail_zh} ${entry.detail_en}`,
      ).not.toContain('rnr_book');
    } finally {
      db.close();
    }
  });
});

import { describe, expect, it } from 'vitest';
import { AiloraError } from '@ailora/protocol';
import {
  BrowserSessionGrantStore,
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

  it('lists active capability/preapproval/browser-session authorizations and revokes each kind by id', () => {
    const db = setup();
    try {
      const store = new PreapprovalStore(db);
      const capability = store.createCapabilityGrant({
        connector: 'http',
        destination: 'example.com',
        use_case: 'worker_web_fetch',
        actorDeviceId: 'dev_test',
        nowMs: T0,
      }).grant;
      const packageGrant = store.createCapabilityGrant({
        connector: 'sandbox',
        destination: 'package:pnpm:left-pad@0123456789abcdef0123456789abcdef',
        use_case: 'worker_package_install',
        actorDeviceId: 'dev_test',
        nowMs: T0,
      }).grant;
      db.prepare(
        `INSERT INTO capability_grants (
           id, connector, destination, use_case, source_approval_id,
           granted_by_device_id, created_at, updated_at, revoked_at, use_count, last_used_at
         ) VALUES ('cap_legacy_own', 'sandbox', 'tasks/run_1', 'worker_shell_exec', NULL,
           'dev_test', ?, ?, NULL, 0, NULL)`,
      ).run(NOW_ISO, NOW_ISO);

      db.prepare(
        `INSERT INTO routines (id, title, cron_expr, sop_id, config_json, next_run_at, created_at)
         VALUES ('rtn_1', '每日整理', '@daily', NULL, '{}', ?, ?)`,
      ).run(FUTURE_ISO, NOW_ISO);
      const routinePre = store.create(
        {
          connector: 'http',
          destination: 'routine.example',
          use_case: 'worker_web_fetch',
          currency: 'USD',
          constraints: {},
          expires_at: FUTURE_ISO,
          routine_id: 'rtn_1',
          max_actions: 5,
        },
        'dev_test',
        T0,
      );
      db.prepare('UPDATE approval_preapprovals SET used_count = 1 WHERE id = ?').run(routinePre.id);
      const globalPre = store.create(
        {
          connector: 'http',
          destination: 'docs.example',
          use_case: 'worker_web_fetch',
          currency: 'USD',
          constraints: {},
          expires_at: FUTURE_ISO,
        },
        'dev_test',
        T0,
      );
      store.create(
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
      db.prepare(
        `INSERT INTO approval_preapprovals (
           id, connector, destination, use_case, constraints_json, expires_at, granted_by_device_id,
           revoked_at, created_at, routine_id, max_actions, used_count
         ) VALUES ('pre_expired', 'http', 'old.example', 'worker_web_fetch', '{}', ?, 'dev_test',
           NULL, ?, NULL, NULL, 0)`,
      ).run(new Date(T0 - 1000).toISOString(), NOW_ISO);
      db.prepare(
        `INSERT INTO approval_preapprovals (
           id, connector, destination, use_case, constraints_json, expires_at, granted_by_device_id,
           revoked_at, created_at, routine_id, max_actions, used_count
         ) VALUES ('pre_exhausted', 'http', 'used.example', 'worker_web_fetch', '{}', ?, 'dev_test',
           NULL, ?, NULL, 1, 1)`,
      ).run(FUTURE_ISO, NOW_ISO);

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
      const sessionGrant = new BrowserSessionGrantStore(db).create({
        runId: run.id,
        site: 'shop.example.com',
        useCase: 'browser_click',
        actorDeviceId: 'dev_test',
        nowMs: T0,
      });

      const items = listActiveAuthorizations(db, { nowMs: T0 });
      expect(items.map((item) => item.id)).toEqual(
        expect.arrayContaining([
          capability.id,
          packageGrant.id,
          routinePre.id,
          globalPre.id,
          sessionGrant.id,
        ]),
      );
      expect(items.some((item) => item.id === 'cap_legacy_own')).toBe(false);
      expect(items.some((item) => item.id === 'pre_expired')).toBe(false);
      expect(items.some((item) => item.id === 'pre_exhausted')).toBe(false);
      expect(
        items.some(
          (item) => item.destination === 'shop.example.com' && item.kind === 'preapproval',
        ),
      ).toBe(false);
      const routineEntry = items.find((item) => item.id === routinePre.id)!;
      expect(routineEntry).toMatchObject({
        kind: 'preapproval',
        max_actions: 5,
        used_count: 1,
        remaining_actions: 4,
        routine_id: 'rtn_1',
        expires_at: FUTURE_ISO,
      });
      const globalEntry = items.find((item) => item.id === globalPre.id)!;
      expect(globalEntry).toMatchObject({
        kind: 'preapproval',
        max_actions: null,
        remaining_actions: null,
        routine_id: null,
      });
      const packageEntry = items.find((item) => item.id === packageGrant.id)!;
      expect(packageEntry.destination_label_zh).toContain('left-pad · pnpm');
      expect(packageEntry.destination_label_en).toContain('left-pad · pnpm');
      const sessionEntry = items.find((item) => item.id === sessionGrant.id)!;
      expect(sessionEntry).toMatchObject({
        kind: 'browser_session_grant',
        connector: 'browser',
        destination: 'https://shop.example.com',
        use_case: 'browser_click',
        site: 'https://shop.example.com',
        action_class: 'click',
        run_id: run.id,
      });

      const revokedCapability = revokeAuthorization({
        db,
        id: capability.id,
        actor: 'dev_test',
        nowMs: T0 + 1000,
      });
      expect(revokedCapability).toMatchObject({ ok: true, kind: 'capability_grant' });
      const revokedPreapproval = revokeAuthorization({
        db,
        id: routinePre.id,
        actor: 'dev_test',
        nowMs: T0 + 2000,
      });
      expect(revokedPreapproval).toMatchObject({ ok: true, kind: 'preapproval' });
      const revokedSession = revokeAuthorization({
        db,
        id: sessionGrant.id,
        actor: 'dev_test',
        nowMs: T0 + 3000,
      });
      expect(revokedSession).toMatchObject({ ok: true, kind: 'browser_session_grant' });
      const remaining = listActiveAuthorizations(db, { nowMs: T0 + 4000 }).map((item) => item.id);
      expect(remaining).not.toContain(capability.id);
      expect(remaining).not.toContain(routinePre.id);
      expect(remaining).not.toContain(sessionGrant.id);
      expect(remaining).toContain(globalPre.id);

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
});

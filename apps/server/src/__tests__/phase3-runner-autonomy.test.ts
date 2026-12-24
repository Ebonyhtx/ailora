import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import type { DatabaseSync } from 'node:sqlite';
import { AiloraError, formatApprovalDestinationLabel } from '@ailora/protocol';
import {
  ApprovalGate,
  AutonomyGrantStore,
  PermissionEngine,
  buildRunnerProjectOffer,
} from '../approval/index.js';
import { openAiloraDatabase, revokeRunnerDevice, runMigrations } from '../db/index.js';
import { exportBackupZip, planAndRestoreBackup } from '../interaction/backup.js';
import { RunStore } from '../orchestrator/index.js';
import { runnerPermissionRequiresCheckpoint } from '../worker/acp-runtime.js';

function setupDb(): {
  readonly db: DatabaseSync;
  readonly store: AutonomyGrantStore;
  readonly engine: PermissionEngine;
} {
  const db = openAiloraDatabase({ dbPath: ':memory:' });
  runMigrations(db);
  const gate = new ApprovalGate(db);
  return {
    db,
    store: new AutonomyGrantStore(db),
    engine: new PermissionEngine({ approvalGate: gate }),
  };
}

function insertRunnerDevice(
  db: DatabaseSync,
  input: {
    readonly id: string;
    readonly displayName: string;
    readonly allowedWorkspaces: readonly string[];
    readonly revokedAt?: string | null;
  },
): void {
  const nowIso = '2026-12-24T00:00:00.000Z';
  db.prepare(
    `INSERT INTO runner_devices (
       id, display_name, token_hash, profiles_json, allowed_workspaces_json,
       capabilities_json, paired_at, last_seen_at, revoked_at, created_at
     ) VALUES (?, ?, ?, '[]', ?, '{}', ?, ?, ?, ?)`,
  ).run(
    input.id,
    input.displayName,
    `${input.id}_`.padEnd(64, 'a'),
    JSON.stringify(input.allowedWorkspaces),
    nowIso,
    nowIso,
    input.revokedAt ?? null,
    nowIso,
  );
}

describe('ADR-0084 runner workspace project grants, denials and offers', () => {
  it('matches project grants by runner device and workspace, covers subpaths, and deterministically denies scope mismatches with audits', () => {
    const { db, store, engine } = setupDb();
    try {
      const now = Date.now();
      const workspace = '/srv/projects/book';
      const otherWorkspace = '/srv/projects/other';
      const grant = store.createGrant({
        spec: {
          kind: 'project',
          scope: {
            target_kind: 'runner_workspace',
            runner_device_id: 'rnr_book',
            workspace_path: workspace,
          },
          constraints: { allowed_subpaths: ['src'] },
        },
        sourceKind: 'approval_remember',
        sourceRef: 'apr_runner_book',
        nowMs: now,
      }).grant;
      const base = {
        connector: 'sandbox',
        destination: 'runner:rnr_book:hash',
        use_case: 'runner_file_write',
        risk_tier: 'medium' as const,
        run_id: 'run_runner_engine',
        capability_hint: 'project' as const,
        nowMs: now + 1,
      };
      const allowed = engine.evaluate({
        ...base,
        detail: {
          runner_device_id: 'rnr_book',
          workspace_path: workspace,
          relative_path: 'src/a.ts',
          required_paths: ['src/a.ts'],
        },
      });
      expect(allowed).toMatchObject({
        outcome: 'allow',
        reason_code: 'autonomy_grant',
        grant_id: grant.id,
      });
      expect(store.getById(grant.id)?.used_count).toBe(1);

      const outOfSubpath = engine.evaluate({
        ...base,
        detail: {
          runner_device_id: 'rnr_book',
          workspace_path: workspace,
          relative_path: 'docs/a.md',
          required_paths: ['docs/a.md'],
        },
      });
      expect(outOfSubpath).toMatchObject({
        outcome: 'deny',
        reason_code: 'project_path_out_of_scope',
        policy: 'autonomy_grant_scope',
        grant_id: grant.id,
      });
      expect(outOfSubpath.error?.code).toBe('ERR_POLICY_DENIED');
      expect(outOfSubpath.agent_feedback).toContain('outside the handed-over project scope');
      expect(outOfSubpath.user_summary).toContain('已经拦下');

      // Targets on another workspace or device are a missing scope, not an expansion: they
      // fall through to the normal ask/offer flow instead of being denied by workspace A's grant.
      const otherWorkspaceResult = engine.evaluate({
        ...base,
        detail: {
          runner_device_id: 'rnr_book',
          workspace_path: otherWorkspace,
          relative_path: 'src/a.ts',
          required_paths: ['src/a.ts'],
        },
      });
      expect(otherWorkspaceResult.outcome).toBe('ask_user');
      expect(otherWorkspaceResult.grant_id).toBeUndefined();

      const otherDevice = engine.evaluate({
        ...base,
        detail: {
          runner_device_id: 'rnr_other',
          workspace_path: workspace,
          relative_path: 'src/a.ts',
          required_paths: ['src/a.ts'],
        },
      });
      expect(otherDevice.outcome).toBe('ask_user');
      expect(otherDevice.grant_id).toBeUndefined();
      const bothMismatch = engine.evaluate({
        ...base,
        detail: {
          runner_device_id: 'rnr_other',
          workspace_path: otherWorkspace,
          relative_path: 'src/a.ts',
          required_paths: ['src/a.ts'],
        },
      });
      expect(bothMismatch.outcome).toBe('ask_user');
      expect(bothMismatch.grant_id).toBeUndefined();
      expect(store.getById(grant.id)?.used_count).toBe(1);

      // One in-scope path plus one out-of-scope path must not match or consume the grant.
      const multiPathOutside = engine.evaluate({
        ...base,
        detail: {
          runner_device_id: 'rnr_book',
          workspace_path: workspace,
          relative_path: 'src/a.ts',
          required_paths: ['src/a.ts', 'docs/a.md'],
        },
      });
      expect(multiPathOutside).toMatchObject({
        outcome: 'deny',
        reason_code: 'project_path_out_of_scope',
        grant_id: grant.id,
      });
      // Non-canonical traversal workspace paths never match a canonical grant; they are not
      // an expansion of the existing workspace A grant and fall through to ask.
      const traversalWorkspace = engine.evaluate({
        ...base,
        detail: {
          runner_device_id: 'rnr_book',
          workspace_path: `${workspace}/../other`,
          relative_path: 'src/a.ts',
          required_paths: ['src/a.ts'],
        },
      });
      expect(traversalWorkspace.outcome).toBe('ask_user');
      // Separator variants of the same canonical Windows path compare equal.
      const winGrant = store.createGrant({
        spec: {
          kind: 'project',
          scope: {
            target_kind: 'runner_workspace',
            runner_device_id: 'rnr_win',
            workspace_path: 'D:\\Work\\Book',
          },
          constraints: {},
        },
        sourceKind: 'approval_remember',
        sourceRef: 'apr_runner_win',
        nowMs: now,
      }).grant;
      const winMatch = engine.evaluate({
        ...base,
        use_case: 'runner_file_write',
        destination: 'runner:rnr_win:hash',
        detail: {
          runner_device_id: 'rnr_win',
          workspace_path: 'D:/Work/Book',
          relative_path: 'src/a.ts',
          required_paths: ['src/a.ts'],
        },
      });
      expect(winMatch).toMatchObject({
        outcome: 'allow',
        reason_code: 'autonomy_grant',
        grant_id: winGrant.id,
      });
      // Read/write requests without concrete paths cannot prove they are inside a project scope.
      const readWithoutPaths = engine.evaluate({
        ...base,
        use_case: 'runner_file_read',
        detail: {
          runner_device_id: 'rnr_book',
          workspace_path: workspace,
        },
      });
      expect(readWithoutPaths).toMatchObject({
        outcome: 'deny',
        reason_code: 'project_path_out_of_scope',
        grant_id: grant.id,
      });

      const deniedAudits = (
        db
          .prepare(
            "SELECT metadata_json FROM audit_logs WHERE action = 'permission.denied' AND target_ref = 'run_runner_engine' ORDER BY rowid ASC",
          )
          .all() as Array<{ metadata_json: string }>
      ).map((row) => JSON.parse(row.metadata_json) as Record<string, unknown>);
      expect(deniedAudits).toHaveLength(3);
      expect(deniedAudits.map((meta) => meta['reason_code'])).toEqual([
        'project_path_out_of_scope',
        'project_path_out_of_scope',
        'project_path_out_of_scope',
      ]);
      expect(deniedAudits[0]).toMatchObject({
        connector: 'sandbox',
        use_case: 'runner_file_write',
        grant_id: grant.id,
        runner_device_id: 'rnr_book',
        workspace_path: workspace,
      });
      const autoAllowed = db
        .prepare(
          "SELECT metadata_json FROM audit_logs WHERE action = 'permission.auto_allowed' AND target_ref = ?",
        )
        .get(grant.id) as { metadata_json: string } | undefined;
      expect(autoAllowed).toBeTruthy();
      expect(JSON.parse(autoAllowed!.metadata_json)).toMatchObject({
        grant_id: grant.id,
        use_case: 'runner_file_write',
        run_id: 'run_runner_engine',
      });

      // Commands with no concrete path can match an unscoped runner workspace grant but
      // cannot match a subpath-restricted grant (fail closed).
      const restrictedCommand = engine.evaluate({
        ...base,
        use_case: 'runner_command',
        detail: {
          runner_device_id: 'rnr_book',
          workspace_path: workspace,
        },
      });
      expect(restrictedCommand.outcome).toBe('deny');
      expect(restrictedCommand.reason_code).toBe('project_path_out_of_scope');
      expect(
        db
          .prepare(
            "SELECT COUNT(*) AS cnt FROM audit_logs WHERE action = 'permission.denied' AND target_ref = 'run_runner_engine'",
          )
          .get(),
      ).toEqual({ cnt: 4 });
    } finally {
      db.close();
    }
  });

  it('builds runner-workspace project offers only for active devices and allowlisted workspaces with human labels', () => {
    const db = openAiloraDatabase({ dbPath: ':memory:' });
    runMigrations(db);
    try {
      const workspace = '/srv/projects/book';
      insertRunnerDevice(db, {
        id: 'rnr_book',
        displayName: '书房笔记本',
        allowedWorkspaces: [workspace],
      });
      const offer = buildRunnerProjectOffer({
        db,
        runnerDeviceId: 'rnr_book',
        workspacePath: workspace,
      });
      expect(offer).toBeTruthy();
      expect(offer!.kind).toBe('project');
      expect(offer!.grant.kind).toBe('project');
      if (offer!.grant.kind === 'project') {
        expect(offer!.grant.scope).toEqual({
          target_kind: 'runner_workspace',
          runner_device_id: 'rnr_book',
          workspace_path: workspace,
        });
      }
      expect((offer!.details_zh ?? []).join(' ')).toContain('项目：book（设备 书房笔记本）');
      expect((offer!.details_en ?? []).join(' ')).toContain('Project: book (device 书房笔记本)');
      expect(
        [
          offer!.title_zh,
          offer!.title_en,
          offer!.description_zh,
          offer!.description_en,
          ...(offer!.details_zh ?? []),
          ...(offer!.details_en ?? []),
        ].join(' '),
      ).not.toContain('rnr_book');

      // Only the canonical allowed root is offer-eligible; subdirectories, traversal,
      // relative paths and trailing separators are rejected.
      for (const workspacePath of [
        `${workspace}/parts`,
        `${workspace}/../elsewhere`,
        `${workspace}/./`,
        `${workspace}/`,
        'projects/book',
      ]) {
        expect(
          buildRunnerProjectOffer({
            db,
            runnerDeviceId: 'rnr_book',
            workspacePath,
          }),
          workspacePath,
        ).toBeNull();
      }

      expect(
        buildRunnerProjectOffer({
          db,
          runnerDeviceId: 'rnr_book',
          workspacePath: '/srv/projects/elsewhere',
        }),
      ).toBeNull();
      expect(
        buildRunnerProjectOffer({
          db,
          runnerDeviceId: 'rnr_missing',
          workspacePath: workspace,
        }),
      ).toBeNull();

      insertRunnerDevice(db, {
        id: 'rnr_revoked',
        displayName: 'Revoked Runner',
        allowedWorkspaces: [workspace],
        revokedAt: '2026-12-24T00:00:00.000Z',
      });
      expect(
        buildRunnerProjectOffer({
          db,
          runnerDeviceId: 'rnr_revoked',
          workspacePath: workspace,
        }),
      ).toBeNull();
      expect(formatApprovalDestinationLabel('runner_file_write', 'runner:rnr_book:abc', 'zh')).toBe(
        '项目工作区',
      );
      expect(formatApprovalDestinationLabel('runner_file_write', 'runner:rnr_book:abc', 'en')).toBe(
        'Project workspace',
      );

      // Revoking a paired device revokes its active runner-workspace project grants in the
      // same transaction; unrelated Goal grants remain intact and the change is audited.
      const grantStore = new AutonomyGrantStore(db);
      const boundGrant = grantStore.createGrant({
        spec: {
          kind: 'project',
          scope: {
            target_kind: 'runner_workspace',
            runner_device_id: 'rnr_book',
            workspace_path: workspace,
          },
          constraints: {},
        },
        sourceKind: 'approval_remember',
        sourceRef: 'apr_revoke_bound',
        nowMs: Date.parse('2026-12-24T00:00:00.000Z'),
      }).grant;
      const goalGrant = grantStore.createGrant({
        spec: {
          kind: 'project',
          scope: { target_kind: 'goal_workspace', goal_id: 'gol_revoke_keep' },
          constraints: {},
        },
        sourceKind: 'approval_remember',
        sourceRef: 'apr_revoke_goal',
        nowMs: Date.parse('2026-12-24T00:00:00.000Z'),
      }).grant;
      const revokedAt = '2026-12-24T01:00:00.000Z';
      expect(revokeRunnerDevice(db, 'rnr_book', revokedAt)).toBe(true);
      expect(grantStore.getById(boundGrant.id)?.revoked_at).toBe(revokedAt);
      expect(grantStore.getById(goalGrant.id)?.revoked_at).toBeNull();
      expect(grantStore.listActive(Date.parse(revokedAt)).map((grant) => grant.id)).toEqual([
        goalGrant.id,
      ]);
      const revokeAudit = db
        .prepare(
          "SELECT metadata_json FROM audit_logs WHERE action = 'autonomy_grant.revoked' AND target_ref = ?",
        )
        .get(boundGrant.id) as { metadata_json: string } | undefined;
      expect(revokeAudit).toBeTruthy();
      expect(JSON.parse(revokeAudit!.metadata_json)).toMatchObject({
        grant_id: boundGrant.id,
        reason: 'runner_device_revoked',
        runner_device_id: 'rnr_book',
      });
    } finally {
      db.close();
    }
  });

  it('expires pending runner approvals and refuses stale offers after runner device revocation', () => {
    const { db, store } = setupDb();
    try {
      const now = Date.parse('2026-12-24T00:00:00.000Z');
      const nowIso = new Date(now).toISOString();
      const revokedAt = new Date(now + 1000).toISOString();
      const workspace = '/srv/projects/stale';
      insertRunnerDevice(db, {
        id: 'rnr_stale',
        displayName: 'Stale Runner',
        allowedWorkspaces: [workspace],
      });
      db.prepare(
        `INSERT OR IGNORE INTO devices (id, name, platform, public_key, token_hash, last_seen_at, created_at)
         VALUES ('dev_stale', 'Test Device', 'web', 'pub', 'hash_dev_stale', ?, ?)`,
      ).run(nowIso, nowIso);
      const run = new RunStore(db).spawnRun(
        {
          schema_version: '1.0',
          idempotency_key: 'phase3:stale-offer:1',
          trace_id: 'tr_p3_stale_offer',
          thread_id: 'thread_main',
          session_key: 'ailora:web:thread_main',
          title: 'Stale runner offer',
          intent: 'Verify stale runner offers cannot recreate grants',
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
        nowIso,
      ).run;
      const offer = buildRunnerProjectOffer({
        db,
        runnerDeviceId: 'rnr_stale',
        workspacePath: workspace,
      });
      expect(offer).toBeTruthy();
      const gate = new ApprovalGate(db);
      const pending = gate.createPendingApproval({
        runId: run.id,
        cardMessageId: 'msg_p3_stale_offer',
        connector: 'sandbox',
        destination: 'runner:rnr_stale:hash',
        useCase: 'runner_file_write',
        impactSummary: '在项目工作区写入 src/a.ts',
        riskTier: 'medium',
        scope: 'once',
        autonomyOffers: [offer!],
        actionContext: { runner_device_id: 'rnr_stale', workspace_path: workspace },
        nowMs: now,
      });
      expect(revokeRunnerDevice(db, 'rnr_stale', revokedAt)).toBe(true);
      expect(gate.getById(pending.id)?.status).toBe('expired');
      const expiryAudit = db
        .prepare(
          "SELECT metadata_json FROM audit_logs WHERE action = 'approval.expired' AND target_ref = ?",
        )
        .get(pending.id) as { metadata_json: string } | undefined;
      expect(expiryAudit).toBeTruthy();
      expect(JSON.parse(expiryAudit!.metadata_json)).toMatchObject({
        reason: 'runner_device_revoked',
        runner_device_id: 'rnr_stale',
      });
      let decisionError: unknown = null;
      try {
        gate.decideApproval(
          pending.id,
          {
            decision: 'approve',
            decided_by_device_id: 'dev_stale',
            remember_offer_id: offer!.offer_id,
          },
          { nowMs: now + 2000 },
        );
      } catch (err) {
        decisionError = err;
      }
      expect(decisionError).toBeInstanceOf(AiloraError);
      expect((decisionError as AiloraError).code).toBe('ERR_CONFLICT');
      expect(store.listAll(true)).toHaveLength(0);

      // Defense in depth: creating a grant from a stale runner offer also fails closed even if
      // the approval row was not expired by the revocation path.
      let directOfferError: unknown = null;
      try {
        store.createGrantFromOffer({
          offer: offer!,
          sourceKind: 'approval_remember',
          sourceRef: 'apr_p3_stale_direct',
          actorDeviceId: 'dev_stale',
          nowMs: now + 3000,
        });
      } catch (err) {
        directOfferError = err;
      }
      expect(directOfferError).toBeInstanceOf(AiloraError);
      expect((directOfferError as AiloraError).code).toBe('ERR_APPROVAL_DENIED');
      expect((directOfferError as AiloraError).details).toMatchObject({
        reason_code: 'approval_invalid',
      });
      expect(store.listAll(true)).toHaveLength(0);
    } finally {
      db.close();
    }
  });

  it('keeps Goal project grants and runner-workspace grants structurally separate', () => {
    const { db, store, engine } = setupDb();
    try {
      const now = Date.now();
      const nowIso = new Date(now).toISOString();
      const run = new RunStore(db).spawnRun(
        {
          schema_version: '1.0',
          idempotency_key: 'phase3:cross-target:1',
          trace_id: 'tr_p3_cross',
          thread_id: 'thread_main',
          session_key: 'ailora:web:thread_main',
          title: 'Cross-target grant test',
          intent: 'Verify Goal and runner grants do not cross-match',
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
        nowIso,
      ).run;
      db.prepare(
        'INSERT INTO run_context (run_id, key, value_json, updated_at) VALUES (?, ?, ?, ?)',
      ).run(run.id, 'task_meta', JSON.stringify({ goal_id: 'gol_p3_cross' }), nowIso);
      const goalGrant = store.createGrant({
        spec: {
          kind: 'project',
          scope: { target_kind: 'goal_workspace', goal_id: 'gol_p3_cross' },
          constraints: {},
        },
        sourceKind: 'approval_remember',
        sourceRef: 'apr_cross_goal',
        nowMs: now,
      }).grant;
      const runnerGrant = store.createGrant({
        spec: {
          kind: 'project',
          scope: {
            target_kind: 'runner_workspace',
            runner_device_id: 'rnr_cross',
            workspace_path: '/srv/projects/cross',
          },
          constraints: {},
        },
        sourceKind: 'approval_remember',
        sourceRef: 'apr_cross_runner',
        nowMs: now,
      }).grant;
      const runnerBase = {
        connector: 'sandbox',
        destination: 'runner:rnr_cross:hash',
        use_case: 'runner_file_write',
        risk_tier: 'medium' as const,
        run_id: run.id,
        capability_hint: 'project' as const,
        detail: {
          runner_device_id: 'rnr_cross',
          workspace_path: '/srv/projects/cross',
          relative_path: 'src/a.ts',
          required_paths: ['src/a.ts'],
        },
      };
      // In a Goal-bound run, a runner request matches only the runner grant, never the Goal grant.
      const runnerMatch = engine.evaluate(runnerBase);
      expect(runnerMatch).toMatchObject({
        outcome: 'allow',
        reason_code: 'autonomy_grant',
        grant_id: runnerGrant.id,
      });
      expect(store.getById(goalGrant.id)?.used_count).toBe(0);
      expect(store.getById(runnerGrant.id)?.used_count).toBe(1);

      // Without a runner grant, the Goal grant must not authorize or deny the runner request.
      db.prepare(
        `INSERT OR IGNORE INTO devices (id, name, platform, public_key, token_hash, last_seen_at, created_at)
         VALUES ('dev_cross', 'Test Device', 'web', 'pub', 'hash_dev_cross', ?, ?)`,
      ).run(nowIso, nowIso);
      store.revoke(runnerGrant.id, 'dev_cross', now + 1);
      const runnerNoGrant = engine.evaluate(runnerBase);
      expect(runnerNoGrant.outcome).toBe('ask_user');
      expect(store.getById(goalGrant.id)?.used_count).toBe(0);

      // A Goal request matches the Goal grant and never consumes a runner grant.
      const runnerGrant2 = store.createGrant({
        spec: {
          kind: 'project',
          scope: {
            target_kind: 'runner_workspace',
            runner_device_id: 'rnr_cross',
            workspace_path: '/srv/projects/cross',
          },
          constraints: {},
        },
        sourceKind: 'approval_remember',
        sourceRef: 'apr_cross_runner_2',
        nowMs: now + 2,
      }).grant;
      const goalMatch = engine.evaluate({
        connector: 'sandbox',
        destination: 'goal:gol_p3_cross:src/a.ts',
        use_case: 'worker_shell_exec',
        risk_tier: 'medium',
        run_id: run.id,
        capability_hint: 'project',
        detail: { goal_id: 'gol_p3_cross', relative_path: 'src/a.ts' },
      });
      expect(goalMatch).toMatchObject({
        outcome: 'allow',
        reason_code: 'autonomy_grant',
        grant_id: goalGrant.id,
      });
      expect(store.getById(runnerGrant2.id)?.used_count).toBe(0);
    } finally {
      db.close();
    }
  });

  it('prefers a narrower runner-workspace subpath grant over a broader active grant', () => {
    const { db, store, engine } = setupDb();
    try {
      const now = Date.now();
      const workspace = '/srv/projects/narrow';
      const broad = store.createGrant({
        spec: {
          kind: 'project',
          scope: {
            target_kind: 'runner_workspace',
            runner_device_id: 'rnr_narrow',
            workspace_path: workspace,
          },
          constraints: {},
        },
        sourceKind: 'approval_remember',
        sourceRef: 'apr_narrow_broad',
        nowMs: now,
      }).grant;
      const broadSubpath = store.createGrant({
        spec: {
          kind: 'project',
          scope: {
            target_kind: 'runner_workspace',
            runner_device_id: 'rnr_narrow',
            workspace_path: workspace,
          },
          constraints: { allowed_subpaths: ['src'] },
        },
        sourceKind: 'approval_remember',
        sourceRef: 'apr_narrow_src',
        nowMs: now + 1,
      }).grant;
      const narrow = store.createGrant({
        spec: {
          kind: 'project',
          scope: {
            target_kind: 'runner_workspace',
            runner_device_id: 'rnr_narrow',
            workspace_path: workspace,
          },
          constraints: { allowed_subpaths: ['src/a.ts'] },
        },
        sourceKind: 'approval_remember',
        sourceRef: 'apr_narrow_exact',
        nowMs: now + 2,
      }).grant;
      const noisy = store.createGrant({
        spec: {
          kind: 'project',
          scope: {
            target_kind: 'runner_workspace',
            runner_device_id: 'rnr_narrow',
            workspace_path: workspace,
          },
          constraints: { allowed_subpaths: ['src/a.ts', 'very/long/unrelated/path'] },
        },
        sourceKind: 'approval_remember',
        sourceRef: 'apr_narrow_noisy',
        nowMs: now + 3,
      }).grant;
      const result = engine.evaluate({
        connector: 'sandbox',
        destination: 'runner:rnr_narrow:hash',
        use_case: 'runner_file_write',
        risk_tier: 'medium',
        run_id: 'run_runner_narrow',
        capability_hint: 'project',
        detail: {
          runner_device_id: 'rnr_narrow',
          workspace_path: workspace,
          relative_path: 'src/a.ts',
          required_paths: ['src/a.ts'],
        },
      });
      expect(result).toMatchObject({
        outcome: 'allow',
        reason_code: 'autonomy_grant',
        grant_id: narrow.id,
      });
      expect(store.getById(narrow.id)?.used_count).toBe(1);
      expect(store.getById(noisy.id)?.used_count).toBe(0);
      expect(store.getById(broadSubpath.id)?.used_count).toBe(0);
      expect(store.getById(broad.id)?.used_count).toBe(0);
    } finally {
      db.close();
    }
  });

  it('skips restored runner-workspace grants because runner devices re-pair on restore', async () => {
    const sourceDir = mkdtempSync(join(tmpdir(), 'ailora-p3-grant-bak-'));
    const targetDir = mkdtempSync(join(tmpdir(), 'ailora-p3-grant-bak-tgt-'));
    const sourceDb = openAiloraDatabase({ dbPath: ':memory:' });
    const targetDb = openAiloraDatabase({ dbPath: ':memory:' });
    try {
      runMigrations(sourceDb);
      runMigrations(targetDb);
      const now = Date.parse('2026-12-24T00:00:00.000Z');
      const store = new AutonomyGrantStore(sourceDb);
      const kept = store.createGrant({
        spec: {
          kind: 'project',
          scope: { target_kind: 'goal_workspace', goal_id: 'gol_p3_bak' },
          constraints: {},
        },
        sourceKind: 'approval_remember',
        sourceRef: 'apr_p3_bak_goal',
        nowMs: now,
      }).grant;
      store.createGrant({
        spec: {
          kind: 'project',
          scope: {
            target_kind: 'runner_workspace',
            runner_device_id: 'rnr_p3_bak',
            workspace_path: '/srv/projects/bak',
          },
          constraints: {},
        },
        sourceKind: 'approval_remember',
        sourceRef: 'apr_p3_bak_runner',
        nowMs: now + 1,
      });
      // Target database already has its own live runner device + runner-workspace grant.
      insertRunnerDevice(targetDb, {
        id: 'rnr_p3_bak_target',
        displayName: 'Target Runner',
        allowedWorkspaces: ['/srv/projects/target'],
      });
      new AutonomyGrantStore(targetDb).createGrant({
        spec: {
          kind: 'project',
          scope: {
            target_kind: 'runner_workspace',
            runner_device_id: 'rnr_p3_bak_target',
            workspace_path: '/srv/projects/target',
          },
          constraints: {},
        },
        sourceKind: 'approval_remember',
        sourceRef: 'apr_p3_bak_target_runner',
        nowMs: now + 2,
      });
      expect(
        (targetDb.prepare('SELECT COUNT(*) AS cnt FROM runner_devices').get() as { cnt: number })
          .cnt,
      ).toBe(1);
      const exported = exportBackupZip(sourceDb, sourceDir, ['settings']);
      const restored = await planAndRestoreBackup(
        targetDb,
        targetDir,
        { format: 'zip', zipBuffer: exported.buffer, scopes: ['settings'] },
        false,
      );
      expect(restored.ok).toBe(true);
      expect(restored.counts['autonomy_grants']).toBe(1);
      expect(restored.counts['autonomy_grants_runner_workspace_skipped']).toBe(1);
      expect(restored.counts['runner_workspace_grants_cleared']).toBe(1);
      expect(
        (targetDb.prepare('SELECT COUNT(*) AS cnt FROM runner_devices').get() as { cnt: number })
          .cnt,
      ).toBe(0);
      const rows = targetDb
        .prepare('SELECT id, scope_json FROM autonomy_grants ORDER BY id ASC')
        .all() as Array<{ id: string; scope_json: string }>;
      expect(rows).toHaveLength(1);
      expect(rows[0]?.id).toBe(kept.id);
      expect(JSON.parse(rows[0]!.scope_json)).toMatchObject({ target_kind: 'goal_workspace' });
    } finally {
      sourceDb.close();
      targetDb.close();
      rmSync(sourceDir, { recursive: true, force: true });
      rmSync(targetDir, { recursive: true, force: true });
    }
  });

  it('treats contradictory risk metadata and protected typed metadata as checkpoint-only', () => {
    const context = {
      workspace_path: '/srv/projects/book',
      capability: 'file_write' as const,
      target_summary: 'write',
      paths: ['src/a.ts'],
      outside_workspace: false,
    };
    expect(
      runnerPermissionRequiresCheckpoint({
        red_line: false,
        risk_tier: 'high',
        red_line_reasons: [],
        context,
      }),
    ).toBe(true);
    expect(
      runnerPermissionRequiresCheckpoint({
        red_line: false,
        risk_tier: 'medium',
        red_line_reasons: ['payment'],
        context,
      }),
    ).toBe(true);
    expect(
      runnerPermissionRequiresCheckpoint({
        red_line: false,
        risk_tier: 'medium',
        red_line_reasons: [],
        context: { ...context, payment: { operation: 'purchase' } },
      }),
    ).toBe(true);
    expect(
      runnerPermissionRequiresCheckpoint({
        red_line: false,
        risk_tier: 'medium',
        red_line_reasons: [],
        context,
      }),
    ).toBe(false);
  });
});

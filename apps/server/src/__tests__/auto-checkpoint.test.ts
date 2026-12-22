import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { deriveRouteDecision } from '@ailora/protocol';
import {
  SYSTEM_META_KEYS,
  isLocalAutoCheckpointEnabled,
  runHasExternalCommitment,
  writeSystemMeta,
} from '../config/system-meta.js';
import { openAiloraDatabase, runMigrations } from '../db/index.js';
import { RunStore } from '../orchestrator/index.js';
import { resolveHumanDeliveryGate } from '../orchestrator/acceptance/human-gate.js';
import type { CollectedArtifact } from '../orchestrator/acceptance/artifacts.js';
import { createBuiltinWorkerTools } from '../worker/builtin-tools.js';

type MutableBrief = NonNullable<Parameters<RunStore['spawnRun']>[0]['verification_brief']>;

const BASE_ARTIFACT: CollectedArtifact = {
  artifactId: 'art_1',
  title: '阅读应用',
  kind: 'static_html',
  artifactKind: 'static_html',
  libraryItemId: 'lib_app_1',
  mimeType: 'text/html',
  bytes: 1200,
  sha256: 'a'.repeat(64),
};

function spawnAppRun(db: ReturnType<typeof openAiloraDatabase>, key: string, brief: MutableBrief) {
  const store = new RunStore(db);
  return store.spawnRun({
    schema_version: '1.0',
    idempotency_key: key,
    trace_id: `tr_${key}`,
    thread_id: 'thread_main',
    session_key: 'ailora:web:thread_main',
    title: '阅读应用',
    intent: '把文章做成阅读应用',
    acceptance_criteria: [],
    mode: 'react',
    credential_scope: [],
    constraints: {
      max_rounds: 4,
      max_cost_usd: 1.0,
      timeout_ms: 60_000,
      durability: 'async',
    },
    input_refs: [],
    verification_brief: brief,
  }).run;
}

function workerCheckpointTool(
  db: ReturnType<typeof openAiloraDatabase>,
  dataDir: string,
  runId: string,
  traceId = 'tr_auto_tool',
) {
  const built = createBuiltinWorkerTools(
    {
      runId,
      traceId,
      threadId: 'thread_main',
      mode: 'react',
      adapter: 'builtin',
      title: '本地应用',
      intent: '制作应用',
      workspaceSubdir: `tasks/${runId}`,
      acceptanceCriteria: [],
      maxRounds: 4,
      maxCostUsd: 1.0,
      timeoutMs: 60_000,
      inputRefs: [],
      metadata: {},
    },
    {
      db,
      dataDir,
      approvalGate: {} as never,
      preapprovalStore: {} as never,
      gateway: {} as never,
      abortSignal: new AbortController().signal,
      drainSteers: () => [],
    },
  );
  return built.tools['request_human_checkpoint'] as unknown as {
    execute: (
      input: Record<string, unknown>,
      opts: Record<string, unknown>,
    ) => Promise<Record<string, unknown>>;
  };
}

describe('ADR-0074 opt-in auto mode for local non-side-effect checkpoints', () => {
  it('defaults off and fails closed on corrupt ui_prefs_v1', () => {
    const db = openAiloraDatabase({ dbPath: ':memory:' });
    try {
      runMigrations(db);
      expect(isLocalAutoCheckpointEnabled(db)).toBe(false);
      writeSystemMeta(db, SYSTEM_META_KEYS.uiPrefs, '{bad json');
      expect(isLocalAutoCheckpointEnabled(db)).toBe(false);
    } finally {
      db.close();
    }
  });

  it('auto-passes declared aesthetic/plan/delivery and delivery gate when enabled without faking human rows', () => {
    const db = openAiloraDatabase({ dbPath: ':memory:' });
    try {
      runMigrations(db);
      const brief: MutableBrief = {
        deliverable_count: 1,
        artifact_kind: 'static_html',
        artifact_kinds: ['static_html'],
        human_judgment_criteria: ['配色克制'],
        human_checkpoints: [
          { id: 'aesthetic_read', kind: 'aesthetic', title: '观感', required: true },
          { id: 'plan_read', kind: 'plan', title: '结构', required: true },
        ],
      };
      const run = spawnAppRun(db, 'auto-local-on', brief);
      const routeDecision = deriveRouteDecision(brief);

      const offGate = resolveHumanDeliveryGate({
        db,
        run,
        brief,
        routeDecision,
        artifacts: [BASE_ARTIFACT],
        allEvidence: [],
        workspaceSubdir: `tasks/${run.id}`,
      });
      expect(offGate.kind).toBe('suspend');
      expect(offGate.request?.checkpoint_key).toBe('aesthetic_read');

      writeSystemMeta(
        db,
        SYSTEM_META_KEYS.uiPrefs,
        JSON.stringify({ auto_approve_local_checkpoints: true }),
      );
      const onGate = resolveHumanDeliveryGate({
        db,
        run,
        brief,
        routeDecision,
        artifacts: [BASE_ARTIFACT],
        allEvidence: [],
        workspaceSubdir: `tasks/${run.id}`,
      });
      expect(onGate.kind).toBe('auto_approved');
      expect(onGate.autoApprovedKeys).toEqual(
        expect.arrayContaining(['aesthetic_read', 'plan_read']),
      );
      expect(onGate.autoApprovedKeys?.some((k) => k.startsWith('delivery:'))).toBe(true);
      const humanCount = (
        db.prepare('SELECT COUNT(*) AS n FROM human_checkpoints WHERE run_id = ?').get(run.id) as {
          n: number;
        }
      ).n;
      expect(humanCount).toBe(0);
    } finally {
      db.close();
    }
  });

  it('never auto-passes external_commitment, spend, direction, or custom checkpoints', () => {
    const db = openAiloraDatabase({ dbPath: ':memory:' });
    try {
      runMigrations(db);
      writeSystemMeta(
        db,
        SYSTEM_META_KEYS.uiPrefs,
        JSON.stringify({ auto_approve_local_checkpoints: true }),
      );

      const extBrief: MutableBrief = {
        deliverable_count: 1,
        artifact_kind: 'static_html',
        artifact_kinds: ['static_html'],
        external_commitment: true,
        human_judgment_criteria: ['确认'],
      };
      const extRun = spawnAppRun(db, 'auto-local-ext', extBrief);
      expect(
        resolveHumanDeliveryGate({
          db,
          run: extRun,
          brief: extBrief,
          routeDecision: deriveRouteDecision(extBrief),
          artifacts: [BASE_ARTIFACT],
          allEvidence: [],
          workspaceSubdir: `tasks/${extRun.id}`,
        }).kind,
      ).toBe('suspend');

      for (const kind of ['spend', 'direction', 'custom'] as const) {
        const brief: MutableBrief = {
          deliverable_count: 1,
          artifact_kind: 'static_html',
          artifact_kinds: ['static_html'],
          human_checkpoints: [{ id: `cp_${kind}`, kind, title: `需确认 ${kind}`, required: true }],
        };
        const run = spawnAppRun(db, `auto-local-${kind}`, brief);
        const gate = resolveHumanDeliveryGate({
          db,
          run,
          brief,
          routeDecision: deriveRouteDecision(brief),
          artifacts: [BASE_ARTIFACT],
          allEvidence: [],
          workspaceSubdir: `tasks/${run.id}`,
        });
        expect(gate.kind).toBe('suspend');
        expect(gate.request?.checkpoint_key).toBe(`cp_${kind}`);
      }
    } finally {
      db.close();
    }
  });

  it('lets worker request_human_checkpoint auto-pass local aesthetic/delivery but still suspends direction/external', async () => {
    const db = openAiloraDatabase({ dbPath: ':memory:' });
    const dir = mkdtempSync(join(tmpdir(), 'ailora-auto-cp-'));
    try {
      runMigrations(db);
      writeSystemMeta(
        db,
        SYSTEM_META_KEYS.uiPrefs,
        JSON.stringify({ auto_approve_local_checkpoints: true }),
      );

      const localBrief: MutableBrief = {
        deliverable_count: 1,
        artifact_kind: 'static_html',
        artifact_kinds: ['static_html'],
      };
      const localRun = spawnAppRun(db, 'auto-tool-local', localBrief);
      const localBuilt = createBuiltinWorkerTools(
        {
          runId: localRun.id,
          traceId: 'tr_auto_tool_local',
          threadId: 'thread_main',
          mode: 'react',
          adapter: 'builtin',
          title: '本地应用',
          intent: '制作应用',
          workspaceSubdir: `tasks/${localRun.id}`,
          acceptanceCriteria: [],
          maxRounds: 4,
          maxCostUsd: 1.0,
          timeoutMs: 60_000,
          inputRefs: [],
          metadata: {},
        },
        {
          db,
          dataDir: dir,
          approvalGate: {} as never,
          preapprovalStore: {} as never,
          gateway: {} as never,
          abortSignal: new AbortController().signal,
          drainSteers: () => [],
        },
      );
      const reqTool = localBuilt.tools['request_human_checkpoint'] as unknown as {
        execute: (
          input: Record<string, unknown>,
          opts: Record<string, unknown>,
        ) => Promise<Record<string, unknown>>;
      };
      expect(reqTool).toBeTruthy();

      const autoRes = await reqTool.execute(
        {
          checkpoint_key: 'aesthetic_read',
          kind: 'aesthetic',
          title: '整体观感',
          prompt: '看看好不好看',
        },
        { toolCallId: 'tc_1', messages: [], context: {} },
      );
      expect(autoRes['ok']).toBe(true);
      expect(autoRes['auto_approved']).toBe(true);
      const audits = db
        .prepare(
          "SELECT action, actor, target_ref FROM audit_logs WHERE action = 'checkpoint.auto_passed'",
        )
        .all() as Array<{ action: string; actor: string; target_ref: string }>;
      expect(audits).toHaveLength(1);
      expect(audits[0]?.target_ref).toBe(localRun.id);

      const dirRes = await reqTool.execute(
        {
          checkpoint_key: 'pick_style',
          kind: 'direction',
          title: '挑个方向',
          prompt: 'A 还是 B',
        },
        { toolCallId: 'tc_2', messages: [], context: {} },
      );
      expect(dirRes['awaiting_checkpoint']).toBe(true);
      expect(dirRes['auto_approved']).toBeUndefined();

      const extBrief: MutableBrief = {
        deliverable_count: 1,
        artifact_kind: 'static_html',
        artifact_kinds: ['static_html'],
        external_commitment: true,
      };
      const extRun = spawnAppRun(db, 'auto-tool-ext', extBrief);
      const extBuilt = createBuiltinWorkerTools(
        {
          runId: extRun.id,
          traceId: 'tr_auto_tool_ext',
          threadId: 'thread_main',
          mode: 'react',
          adapter: 'builtin',
          title: '外部交付',
          intent: '外部交付',
          workspaceSubdir: `tasks/${extRun.id}`,
          acceptanceCriteria: [],
          maxRounds: 4,
          maxCostUsd: 1.0,
          timeoutMs: 60_000,
          inputRefs: [],
          metadata: {},
        },
        {
          db,
          dataDir: dir,
          approvalGate: {} as never,
          preapprovalStore: {} as never,
          gateway: {} as never,
          abortSignal: new AbortController().signal,
          drainSteers: () => [],
        },
      );
      const extReqTool = extBuilt.tools['request_human_checkpoint'] as unknown as {
        execute: (
          input: Record<string, unknown>,
          opts: Record<string, unknown>,
        ) => Promise<Record<string, unknown>>;
      };
      const extRes = await extReqTool.execute(
        {
          checkpoint_key: 'ext_aesthetic',
          kind: 'aesthetic',
          title: '外部观感',
          prompt: '请确认',
        },
        { toolCallId: 'tc_3', messages: [], context: {} },
      );
      expect(extRes['awaiting_checkpoint']).toBe(true);
      expect(extRes['auto_approved']).toBeUndefined();
    } finally {
      db.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('preserves manually approved refs when other local checkpoints auto-pass', () => {
    const db = openAiloraDatabase({ dbPath: ':memory:' });
    try {
      runMigrations(db);
      writeSystemMeta(
        db,
        SYSTEM_META_KEYS.uiPrefs,
        JSON.stringify({ auto_approve_local_checkpoints: true }),
      );
      const brief: MutableBrief = {
        deliverable_count: 1,
        artifact_kind: 'static_html',
        artifact_kinds: ['static_html'],
        human_judgment_criteria: ['配色克制'],
        human_checkpoints: [
          { id: 'pick_direction', kind: 'direction', title: '挑个方向', required: true },
          { id: 'look_check', kind: 'aesthetic', title: '观感', required: true },
        ],
      };
      const run = spawnAppRun(db, 'auto-mixed-manual', brief);
      const routeDecision = deriveRouteDecision(brief);
      const gateParams = {
        db,
        run,
        brief,
        routeDecision,
        artifacts: [BASE_ARTIFACT],
        allEvidence: [],
        workspaceSubdir: `tasks/${run.id}`,
      };

      // Direction is never auto-passed: it must suspend first.
      const firstGate = resolveHumanDeliveryGate(gateParams);
      expect(firstGate.kind).toBe('suspend');
      expect(firstGate.request?.checkpoint_key).toBe('pick_direction');

      const approvedId = `chk_${run.id}_direction`;
      db.prepare(
        `INSERT INTO human_checkpoints (
           id, run_id, thread_id, card_message_id, checkpoint_key, kind, title, prompt,
           evidence_json, allow_comment, status, spend_json, payment_request_json, created_at, updated_at
         ) VALUES (?, ?, 'thread_main', ?, 'pick_direction', 'direction', '挑个方向', '请选择方向',
           '[]', 1, 'approved', '{}', '{}', ?, ?)`,
      ).run(
        approvedId,
        run.id,
        `msg_${approvedId}`,
        '2026-12-22T14:10:00.000Z',
        '2026-12-22T14:10:00.000Z',
      );

      const mixedGate = resolveHumanDeliveryGate(gateParams);
      expect(mixedGate.kind).toBe('auto_approved');
      expect(mixedGate.checkpointId).toBe(approvedId);
      expect(mixedGate.approvedCheckpointIds).toEqual([approvedId]);
      expect(mixedGate.autoApprovedKeys).toEqual(
        expect.arrayContaining(['look_check', expect.stringMatching(/^delivery:/)]),
      );
      expect(mixedGate.autoApprovedKeys).not.toContain('pick_direction');
    } finally {
      db.close();
    }
  });

  it('fails closed on legacy, partial, or malformed persisted external-commitment markers', () => {
    const db = openAiloraDatabase({ dbPath: ':memory:' });
    try {
      runMigrations(db);
      writeSystemMeta(
        db,
        SYSTEM_META_KEYS.uiPrefs,
        JSON.stringify({ auto_approve_local_checkpoints: true }),
      );
      const brief: MutableBrief = {
        deliverable_count: 1,
        artifact_kind: 'static_html',
        artifact_kinds: ['static_html'],
        human_judgment_criteria: ['确认'],
      };
      const run = spawnAppRun(db, 'auto-external-markers', brief);
      const routeDecision = deriveRouteDecision(brief);
      expect(runHasExternalCommitment(db, run.id)).toBe(false);

      const setRunFields = (fields: Record<string, string | null>) => {
        const keys = Object.keys(fields);
        db.prepare(
          `UPDATE runs SET ${keys.map((key) => `${key} = ?`).join(', ')} WHERE id = ?`,
        ).run(...keys.map((key) => fields[key] ?? null), run.id);
      };
      const gate = () =>
        resolveHumanDeliveryGate({
          db,
          run,
          brief,
          routeDecision,
          artifacts: [BASE_ARTIFACT],
          allEvidence: [],
          workspaceSubdir: `tasks/${run.id}`,
        });

      setRunFields({
        route_rule_id: 'R-EXT-01',
        verification_route: 'external_commitment',
        route_reason_codes_json: '[]',
        verification_brief_json: JSON.stringify({ external_commitment: false }),
      });
      expect(runHasExternalCommitment(db, run.id)).toBe(true);
      expect(gate().kind).toBe('suspend');

      setRunFields({
        route_rule_id: 'R-EVAL-01',
        verification_route: 'independent_eval',
        route_human_checkpoint_reasons_json: '[]',
        route_reason_codes_json: JSON.stringify(['external_commitment']),
        verification_brief_json: JSON.stringify({ external_commitment: false }),
      });
      expect(runHasExternalCommitment(db, run.id)).toBe(true);
      expect(gate().kind).toBe('suspend');

      setRunFields({
        route_rule_id: 'R-EVAL-01',
        verification_route: 'independent_eval',
        route_human_checkpoint_reasons_json: '{}',
        route_reason_codes_json: '[]',
        verification_brief_json: JSON.stringify({ external_commitment: false }),
      });
      expect(runHasExternalCommitment(db, run.id)).toBe(true);
      expect(gate().kind).toBe('suspend');

      setRunFields({
        route_rule_id: 'R-EVAL-01',
        verification_route: 'independent_eval',
        route_human_checkpoint_reasons_json: '[]',
        route_reason_codes_json: '[]',
        verification_brief_json: JSON.stringify({ external_commitment: 'yes' }),
      });
      expect(runHasExternalCommitment(db, run.id)).toBe(true);
      expect(gate().kind).toBe('suspend');
    } finally {
      db.close();
    }
  });

  it('never overrides prior pending, changes_requested, or rejected checkpoint decisions when auto mode is enabled', () => {
    const db = openAiloraDatabase({ dbPath: ':memory:' });
    try {
      runMigrations(db);
      const brief: MutableBrief = {
        deliverable_count: 1,
        artifact_kind: 'static_html',
        artifact_kinds: ['static_html'],
        human_checkpoints: [{ id: 'look_check', kind: 'aesthetic', title: '观感', required: true }],
      };
      const run = spawnAppRun(db, 'auto-negative-declared', brief);
      const routeDecision = deriveRouteDecision(brief);
      const gateParams = {
        db,
        run,
        brief,
        routeDecision,
        artifacts: [BASE_ARTIFACT],
        allEvidence: [],
        workspaceSubdir: `tasks/${run.id}`,
      };

      const insertDecision = (
        id: string,
        key: string,
        kind: 'aesthetic' | 'delivery',
        status: 'pending' | 'changes_requested' | 'rejected',
        createdAt: string,
      ) => {
        db.prepare(
          `INSERT INTO human_checkpoints (
             id, run_id, thread_id, card_message_id, checkpoint_key, kind, title, prompt,
             evidence_json, allow_comment, status, spend_json, payment_request_json, created_at, updated_at
           ) VALUES (?, ?, 'thread_main', ?, ?, ?, '需确认', '请确认', '[]', 1, ?, '{}', '{}', ?, ?)`,
        ).run(id, run.id, `msg_${id}`, key, kind, status, createdAt, createdAt);
      };
      writeSystemMeta(
        db,
        SYSTEM_META_KEYS.uiPrefs,
        JSON.stringify({ auto_approve_local_checkpoints: true }),
      );

      insertDecision(
        'chk_pending_aesthetic',
        'look_check',
        'aesthetic',
        'pending',
        '2026-12-22T14:19:00.000Z',
      );
      const afterPending = resolveHumanDeliveryGate(gateParams);
      expect(afterPending.kind).toBe('suspend');
      expect(afterPending.request?.checkpoint_key).toBe('look_check');

      insertDecision(
        'chk_neg_aesthetic',
        'look_check',
        'aesthetic',
        'changes_requested',
        '2026-12-22T14:20:00.000Z',
      );
      const afterChanges = resolveHumanDeliveryGate(gateParams);
      expect(afterChanges.kind).toBe('suspend');
      expect(afterChanges.request?.checkpoint_key).toBe('look_check');

      insertDecision(
        'chk_rej_aesthetic',
        'look_check',
        'aesthetic',
        'rejected',
        '2026-12-22T14:21:00.000Z',
      );
      const afterReject = resolveHumanDeliveryGate(gateParams);
      expect(afterReject.kind).toBe('suspend');
      expect(afterReject.request?.checkpoint_key).toBe('look_check');

      // A negative delivery decision also keeps suspending instead of auto-approving.
      const deliveryBrief: MutableBrief = {
        deliverable_count: 1,
        artifact_kind: 'static_html',
        artifact_kinds: ['static_html'],
        human_judgment_criteria: ['确认交付观感'],
      };
      const deliveryRun = spawnAppRun(db, 'auto-negative-delivery', deliveryBrief);
      const deliveryRoute = deriveRouteDecision(deliveryBrief);
      const deliveryParams = {
        db,
        run: deliveryRun,
        brief: deliveryBrief,
        routeDecision: deliveryRoute,
        artifacts: [BASE_ARTIFACT],
        allEvidence: [],
        workspaceSubdir: `tasks/${deliveryRun.id}`,
      };
      writeSystemMeta(
        db,
        SYSTEM_META_KEYS.uiPrefs,
        JSON.stringify({ auto_approve_local_checkpoints: false }),
      );
      const key = resolveHumanDeliveryGate(deliveryParams).request?.checkpoint_key;
      expect(key).toMatch(/^delivery:/);
      if (!key) throw new Error('expected delivery checkpoint key');
      db.prepare(
        `INSERT INTO human_checkpoints (
           id, run_id, thread_id, card_message_id, checkpoint_key, kind, title, prompt,
           evidence_json, allow_comment, status, spend_json, payment_request_json, created_at, updated_at
         ) VALUES (?, ?, 'thread_main', ?, ?, 'delivery', '确认交付', '请确认', '[]', 1, 'changes_requested', '{}', '{}', ?, ?)`,
      ).run(
        'chk_neg_delivery',
        deliveryRun.id,
        'msg_chk_neg_delivery',
        key,
        '2026-12-22T14:22:00.000Z',
        '2026-12-22T14:22:00.000Z',
      );
      writeSystemMeta(
        db,
        SYSTEM_META_KEYS.uiPrefs,
        JSON.stringify({ auto_approve_local_checkpoints: true }),
      );
      const deliveryAfterChanges = resolveHumanDeliveryGate(deliveryParams);
      expect(deliveryAfterChanges.kind).toBe('suspend');
      expect(deliveryAfterChanges.request?.checkpoint_key).toBe(key);
    } finally {
      db.close();
    }
  });

  it('never auto-passes worker spend or custom checkpoints even when auto mode is enabled', async () => {
    const db = openAiloraDatabase({ dbPath: ':memory:' });
    const dir = mkdtempSync(join(tmpdir(), 'ailora-auto-cp-custom-'));
    try {
      runMigrations(db);
      writeSystemMeta(
        db,
        SYSTEM_META_KEYS.uiPrefs,
        JSON.stringify({ auto_approve_local_checkpoints: true }),
      );
      for (const variant of [
        {
          key: 'pay_check',
          kind: 'spend' as const,
          title: '确认花费',
          prompt: '这一步会产生花费',
          spend: { amount: 1, currency: 'USD', target: 'Bookshop', quote_ref: 'quote-1' },
        },
        { key: 'custom_check', kind: 'custom' as const, title: '自定义确认', prompt: '请确认' },
      ]) {
        const brief: MutableBrief = {
          deliverable_count: 1,
          artifact_kind: 'static_html',
          artifact_kinds: ['static_html'],
        };
        const run = spawnAppRun(db, `auto-tool-${variant.key}`, brief);
        const built = createBuiltinWorkerTools(
          {
            runId: run.id,
            traceId: `tr_${variant.key}`,
            threadId: 'thread_main',
            mode: 'react',
            adapter: 'builtin',
            title: variant.title,
            intent: variant.title,
            workspaceSubdir: `tasks/${run.id}`,
            acceptanceCriteria: [],
            maxRounds: 4,
            maxCostUsd: 1.0,
            timeoutMs: 60_000,
            inputRefs: [],
            metadata: {},
          },
          {
            db,
            dataDir: dir,
            approvalGate: {} as never,
            preapprovalStore: {} as never,
            gateway: {} as never,
            abortSignal: new AbortController().signal,
            drainSteers: () => [],
          },
        );
        const tool = built.tools['request_human_checkpoint'] as unknown as {
          execute: (
            input: Record<string, unknown>,
            opts: Record<string, unknown>,
          ) => Promise<Record<string, unknown>>;
        };
        const result = await tool.execute(
          {
            checkpoint_key: variant.key,
            kind: variant.kind,
            title: variant.title,
            prompt: variant.prompt,
            ...(variant.spend ? { spend: variant.spend } : {}),
          },
          { toolCallId: `tc_${variant.key}`, messages: [], context: {} },
        );
        expect(result['awaiting_checkpoint']).toBe(true);
        expect(result['auto_approved']).toBeUndefined();
      }
    } finally {
      db.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('worker auto-pass respects prior decisions and separates distinct unkeyed checkpoints', async () => {
    const db = openAiloraDatabase({ dbPath: ':memory:' });
    const dir = mkdtempSync(join(tmpdir(), 'ailora-auto-cp-prior-'));
    try {
      runMigrations(db);
      writeSystemMeta(
        db,
        SYSTEM_META_KEYS.uiPrefs,
        JSON.stringify({ auto_approve_local_checkpoints: true }),
      );
      const brief: MutableBrief = {
        deliverable_count: 1,
        artifact_kind: 'static_html',
        artifact_kinds: ['static_html'],
      };
      const opts = (id: string) => ({ toolCallId: id, messages: [], context: {} });
      const auditCount = (runId: string) =>
        (
          db
            .prepare(
              "SELECT COUNT(*) AS n FROM audit_logs WHERE action = 'checkpoint.auto_passed' AND target_ref = ?",
            )
            .get(runId) as { n: number }
        ).n;
      const insertRow = (
        runId: string,
        id: string,
        checkpointKey: string | null,
        status: 'pending' | 'approved' | 'changes_requested' | 'rejected' | 'cancelled',
        createdAt: string,
      ) => {
        db.prepare(
          `INSERT INTO human_checkpoints (
             id, run_id, thread_id, card_message_id, checkpoint_key, kind, title, prompt,
             evidence_json, allow_comment, status, spend_json, payment_request_json, created_at, updated_at
           ) VALUES (?, ?, 'thread_main', ?, ?, 'aesthetic', '需确认', '请确认', '[]', 1, ?, '{}', '{}', ?, ?)`,
        ).run(id, runId, `msg_${id}`, checkpointKey, status, createdAt, createdAt);
      };
      const input = {
        checkpoint_key: 'look_check',
        kind: 'aesthetic',
        title: '整体观感',
        prompt: '看看好不好看',
      };

      // No prior decision: repeated identical call is audited once (idempotent replay).
      const replayRun = spawnAppRun(db, 'auto-tool-replay', brief);
      const replayTool = workerCheckpointTool(db, dir, replayRun.id, 'tr_replay');
      expect((await replayTool.execute(input, opts('tc_1')))['auto_approved']).toBe(true);
      expect(auditCount(replayRun.id)).toBe(1);
      expect((await replayTool.execute(input, opts('tc_replay')))['auto_approved']).toBe(true);
      expect(auditCount(replayRun.id)).toBe(1);

      // Pending / approved / changes_requested / rejected rows block auto-pass and suspend instead.
      for (const variant of [
        { key: 'chk_pending', status: 'pending' as const },
        { key: 'chk_approved', status: 'approved' as const },
        { key: 'chk_changes', status: 'changes_requested' as const },
        { key: 'chk_rejected', status: 'rejected' as const },
      ]) {
        const run = spawnAppRun(db, `auto-tool-${variant.key}`, brief);
        insertRow(run.id, variant.key, 'look_check', variant.status, '2026-12-22T15:01:00.000Z');
        const tool = workerCheckpointTool(db, dir, run.id, `tr_${variant.key}`);
        const result = await tool.execute(input, opts(`tc_${variant.key}`));
        expect(result['awaiting_checkpoint']).toBe(true);
        expect(result['auto_approved']).toBeUndefined();
        expect(auditCount(run.id)).toBe(0);
      }

      // A cancelled latest decision allows a fresh auto-pass (older decisions don't block).
      const cancelRun = spawnAppRun(db, 'auto-tool-cancelled-latest', brief);
      insertRow(
        cancelRun.id,
        'chk_cancel_old_rejected',
        'look_check',
        'rejected',
        '2026-12-21T15:01:00.000Z',
      );
      insertRow(
        cancelRun.id,
        'chk_cancel_latest',
        'look_check',
        'cancelled',
        '2026-12-21T15:02:00.000Z',
      );
      const cancelTool = workerCheckpointTool(db, dir, cancelRun.id, 'tr_cancelled_latest');
      const cancelled = await cancelTool.execute(input, opts('tc_cancelled'));
      expect(cancelled['auto_approved']).toBe(true);
      expect(auditCount(cancelRun.id)).toBe(1);
      const cancelledReplay = await cancelTool.execute(input, opts('tc_cancelled_replay'));
      expect(cancelledReplay['auto_approved']).toBe(true);
      expect(auditCount(cancelRun.id)).toBe(1);

      // Unkeyed same-kind checkpoints with distinct requests each get an audit row; exact replay stays idempotent.
      const unkeyedRun = spawnAppRun(db, 'auto-tool-unkeyed', brief);
      const unkeyedTool = workerCheckpointTool(db, dir, unkeyedRun.id, 'tr_unkeyed');
      const unkeyedA = await unkeyedTool.execute(
        { kind: 'aesthetic', title: '观感甲', prompt: '看甲' },
        opts('tc_unkeyed_a'),
      );
      expect(unkeyedA['auto_approved']).toBe(true);
      expect(auditCount(unkeyedRun.id)).toBe(1);
      const unkeyedBInput = { kind: 'aesthetic', title: '观感乙', prompt: '看乙' };
      const unkeyedB = await unkeyedTool.execute(unkeyedBInput, opts('tc_unkeyed_b'));
      expect(unkeyedB['auto_approved']).toBe(true);
      expect(auditCount(unkeyedRun.id)).toBe(2);
      const unkeyedReplay = await unkeyedTool.execute(unkeyedBInput, opts('tc_unkeyed_b_replay'));
      expect(unkeyedReplay['auto_approved']).toBe(true);
      expect(auditCount(unkeyedRun.id)).toBe(2);
    } finally {
      db.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('worker fails closed on legacy external markers and invalid route policy shapes', async () => {
    const db = openAiloraDatabase({ dbPath: ':memory:' });
    const dir = mkdtempSync(join(tmpdir(), 'ailora-auto-cp-worker-ext-'));
    try {
      runMigrations(db);
      writeSystemMeta(
        db,
        SYSTEM_META_KEYS.uiPrefs,
        JSON.stringify({ auto_approve_local_checkpoints: true }),
      );
      const cases: Array<{ key: string; fields: Record<string, string> }> = [
        {
          key: 'legacy-ext-rule',
          fields: {
            route_rule_id: 'R-EXT-01',
            verification_route: 'external_commitment',
            route_reason_codes_json: '[]',
            verification_brief_json: JSON.stringify({ external_commitment: false }),
          },
        },
        {
          key: 'legacy-ext-reason',
          fields: {
            route_rule_id: 'R-EVAL-01',
            verification_route: 'independent_eval',
            route_human_checkpoint_reasons_json: '[]',
            route_reason_codes_json: JSON.stringify(['external_commitment']),
            verification_brief_json: JSON.stringify({ external_commitment: false }),
          },
        },
        {
          key: 'wrong-shape-reasons',
          fields: {
            route_human_checkpoint_reasons_json: '{}',
          },
        },
        {
          key: 'wrong-shape-brief',
          fields: {
            verification_brief_json: '[]',
          },
        },
      ];
      for (const variant of cases) {
        const run = spawnAppRun(db, `auto-tool-${variant.key}`, {
          deliverable_count: 1,
          artifact_kind: 'static_html',
          artifact_kinds: ['static_html'],
        });
        const keys = Object.keys(variant.fields);
        db.prepare(
          `UPDATE runs SET ${keys.map((key) => `${key} = ?`).join(', ')} WHERE id = ?`,
        ).run(...keys.map((key) => variant.fields[key] ?? ''), run.id);
        const tool = workerCheckpointTool(db, dir, run.id, `tr_${variant.key}`);
        const result = await tool.execute(
          {
            checkpoint_key: 'look_check',
            kind: 'aesthetic',
            title: '外部观感',
            prompt: '请确认',
          },
          { toolCallId: `tc_${variant.key}`, messages: [], context: {} },
        );
        expect(result['awaiting_checkpoint']).toBe(true);
        expect(result['auto_approved']).toBeUndefined();
        const audits = (
          db
            .prepare(
              "SELECT COUNT(*) AS n FROM audit_logs WHERE action = 'checkpoint.auto_passed' AND target_ref = ?",
            )
            .get(run.id) as { n: number }
        ).n;
        expect(audits).toBe(0);
      }
    } finally {
      db.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('carries auto-skipped declared keys on satisfied gate results when delivery was already approved', () => {
    const db = openAiloraDatabase({ dbPath: ':memory:' });
    try {
      runMigrations(db);
      const brief: MutableBrief = {
        deliverable_count: 1,
        artifact_kind: 'static_html',
        artifact_kinds: ['static_html'],
        human_judgment_criteria: ['配色克制'],
        human_checkpoints: [{ id: 'look_check', kind: 'aesthetic', title: '观感', required: true }],
      };
      const run = spawnAppRun(db, 'auto-satisfied-gate', brief);
      const routeDecision = deriveRouteDecision(brief);
      const gateParams = {
        db,
        run,
        brief,
        routeDecision,
        artifacts: [BASE_ARTIFACT],
        allEvidence: [],
        workspaceSubdir: `tasks/${run.id}`,
      };
      const deliveryKey = resolveHumanDeliveryGate({
        ...gateParams,
        brief: { ...brief, human_checkpoints: [] },
      }).request?.checkpoint_key;
      expect(deliveryKey).toMatch(/^delivery:/);
      if (!deliveryKey) throw new Error('expected delivery checkpoint key');
      const deliveryId = 'chk_auto_satisfied_delivery';
      db.prepare(
        `INSERT INTO human_checkpoints (
           id, run_id, thread_id, card_message_id, checkpoint_key, kind, title, prompt,
           evidence_json, allow_comment, status, spend_json, payment_request_json, created_at, updated_at
         ) VALUES (?, ?, 'thread_main', ?, ?, 'delivery', '确认交付', '请确认', '[]', 1, 'approved', '{}', '{}', ?, ?)`,
      ).run(
        deliveryId,
        run.id,
        `msg_${deliveryId}`,
        deliveryKey,
        '2026-12-22T15:10:00.000Z',
        '2026-12-22T15:10:00.000Z',
      );
      writeSystemMeta(
        db,
        SYSTEM_META_KEYS.uiPrefs,
        JSON.stringify({ auto_approve_local_checkpoints: true }),
      );
      const satisfied = resolveHumanDeliveryGate(gateParams);
      expect(satisfied.kind).toBe('satisfied');
      expect(satisfied.checkpointId).toBe(deliveryId);
      expect(satisfied.approvedCheckpointIds).toEqual([deliveryId]);
      expect(satisfied.autoApprovedKeys).toEqual(['look_check']);
    } finally {
      db.close();
    }
  });
});

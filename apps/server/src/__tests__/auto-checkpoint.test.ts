import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { deriveRouteDecision } from '@ailora/protocol';
import {
  SYSTEM_META_KEYS,
  resolveLocalHumanGatePolicy,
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

const executeOpts = (id: string) => ({ toolCallId: id, messages: [], context: {} });

describe('ADR-0083 local delivery policy and human judgment gate', () => {
  it('separates local convenience from human judgment in the pure policy helper', () => {
    expect(
      resolveLocalHumanGatePolicy({
        hasExternalCommitment: false,
        hasSpend: false,
        declaredCheckpointCount: 0,
        humanJudgmentCriteriaCount: 0,
        hasHumanOnlyArtifactKind: false,
        routeNeedsHuman: false,
      }),
    ).toEqual({
      human_required: false,
      auto_deliver_allowed: true,
      reason: 'local_no_human_judgment',
    });
    expect(
      resolveLocalHumanGatePolicy({
        hasExternalCommitment: false,
        hasSpend: false,
        declaredCheckpointCount: 0,
        humanJudgmentCriteriaCount: 1,
        hasHumanOnlyArtifactKind: false,
        routeNeedsHuman: false,
      }),
    ).toEqual({
      human_required: false,
      auto_deliver_allowed: true,
      reason: 'local_no_human_judgment',
    });
    for (const signal of [
      { hasExternalCommitment: true },
      { hasSpend: true },
      { declaredCheckpointCount: 1 },
      { hasHumanOnlyArtifactKind: true },
      { routeNeedsHuman: true },
    ]) {
      const policy = resolveLocalHumanGatePolicy({
        hasExternalCommitment: false,
        hasSpend: false,
        declaredCheckpointCount: 0,
        humanJudgmentCriteriaCount: 0,
        hasHumanOnlyArtifactKind: false,
        routeNeedsHuman: false,
        ...signal,
      });
      expect(policy.human_required, JSON.stringify(signal)).toBe(true);
      expect(policy.auto_deliver_allowed).toBe(false);
      expect(policy.reason).toBe('human_judgment_required');
    }
  });

  it('delivers pure local work directly with local_no_human_judgment and never reads the removed preference', () => {
    const db = openAiloraDatabase({ dbPath: ':memory:' });
    try {
      runMigrations(db);
      const brief: MutableBrief = {
        deliverable_count: 1,
        artifact_kind: 'static_html',
        artifact_kinds: ['static_html'],
      };
      const run = spawnAppRun(db, 'local-direct', brief);
      // Old preference values are ignored: the pure local path is structural, not a setting.
      for (const legacyPref of [undefined, true, false]) {
        if (legacyPref !== undefined) {
          writeSystemMeta(
            db,
            SYSTEM_META_KEYS.uiPrefs,
            JSON.stringify({ auto_approve_local_checkpoints: legacyPref }),
          );
        }
        const gate = resolveHumanDeliveryGate({
          db,
          run,
          brief,
          routeDecision: deriveRouteDecision(brief),
          artifacts: [BASE_ARTIFACT],
          allEvidence: [],
          workspaceSubdir: `tasks/${run.id}`,
        });
        expect(gate.kind).toBe('auto_approved');
        expect(gate.autoApprovedKeys).toEqual(['local_no_human_judgment']);
      }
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

  it('suspends one merged human card for criteria and declared checkpoints without losing standards', () => {
    const db = openAiloraDatabase({ dbPath: ':memory:' });
    try {
      runMigrations(db);
      const brief: MutableBrief = {
        deliverable_count: 1,
        artifact_kind: 'static_html',
        artifact_kinds: ['static_html'],
        human_judgment_criteria: ['配色克制', '标题清楚'],
        human_checkpoints: [
          { id: 'aesthetic_read', kind: 'aesthetic', title: '观感', required: true },
          { id: 'plan_read', kind: 'plan', title: '结构', required: true },
        ],
      };
      const run = spawnAppRun(db, 'human-merged', brief);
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
      expect(gate.request?.checkpoint_key).toMatch(/^delivery:/);
      expect(gate.request?.prompt).toContain('配色克制');
      expect(gate.request?.prompt).toContain('标题清楚');
      expect(gate.request?.prompt).toContain('观感');
      expect(gate.request?.prompt).toContain('结构');
      expect(gate.request?.evidence?.length).toBeGreaterThan(0);
      const rows = (
        db.prepare('SELECT COUNT(*) AS n FROM human_checkpoints WHERE run_id = ?').get(run.id) as {
          n: number;
        }
      ).n;
      expect(rows).toBe(0);
    } finally {
      db.close();
    }
  });

  it('keeps a single declared checkpoint key when no combined standards are present', () => {
    const db = openAiloraDatabase({ dbPath: ':memory:' });
    try {
      runMigrations(db);
      const brief: MutableBrief = {
        deliverable_count: 1,
        artifact_kind: 'static_html',
        artifact_kinds: ['static_html'],
        human_checkpoints: [{ id: 'look_check', kind: 'aesthetic', title: '观感', required: true }],
      };
      const run = spawnAppRun(db, 'single-declared', brief);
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
      expect(gate.request?.checkpoint_key).toBe('look_check');
    } finally {
      db.close();
    }
  });

  it('never delivers external commitment, spend, human-only artifacts, direction, or custom checkpoints directly', () => {
    const db = openAiloraDatabase({ dbPath: ':memory:' });
    try {
      runMigrations(db);
      const externalBrief: MutableBrief = {
        deliverable_count: 1,
        artifact_kind: 'static_html',
        artifact_kinds: ['static_html'],
        external_commitment: true,
        human_judgment_criteria: ['确认对外发送内容'],
      };
      const externalRun = spawnAppRun(db, 'human-external', externalBrief);
      const externalGate = resolveHumanDeliveryGate({
        db,
        run: externalRun,
        brief: externalBrief,
        routeDecision: deriveRouteDecision(externalBrief),
        artifacts: [BASE_ARTIFACT],
        allEvidence: [],
        workspaceSubdir: `tasks/${externalRun.id}`,
      });
      expect(externalGate.kind).toBe('suspend');
      expect(externalGate.request?.prompt).toContain('对外');

      const imageBrief: MutableBrief = {
        deliverable_count: 1,
        artifact_kind: 'image_png',
        artifact_kinds: ['image_png'],
      };
      const imageRun = spawnAppRun(db, 'human-only-image', imageBrief);
      const imageGate = resolveHumanDeliveryGate({
        db,
        run: imageRun,
        brief: imageBrief,
        routeDecision: deriveRouteDecision(imageBrief),
        artifacts: [{ ...BASE_ARTIFACT, artifactKind: 'image_png', kind: 'image_png' }],
        allEvidence: [],
        workspaceSubdir: `tasks/${imageRun.id}`,
      });
      expect(imageGate.kind).toBe('suspend');

      for (const kind of ['spend', 'direction', 'custom'] as const) {
        const brief: MutableBrief = {
          deliverable_count: 1,
          artifact_kind: 'static_html',
          artifact_kinds: ['static_html'],
          human_checkpoints: [{ id: `cp_${kind}`, kind, title: `需确认 ${kind}`, required: true }],
        };
        const run = spawnAppRun(db, `human-${kind}`, brief);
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

  it('worker request_human_checkpoint always suspends and never fakes local auto approval', async () => {
    const db = openAiloraDatabase({ dbPath: ':memory:' });
    const dir = mkdtempSync(join(tmpdir(), 'ailora-human-cp-'));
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
      const run = spawnAppRun(db, 'worker-always-suspend', brief);
      const tool = workerCheckpointTool(db, dir, run.id);
      for (const input of [
        {
          checkpoint_key: 'aesthetic_read',
          kind: 'aesthetic',
          title: '整体观感',
          prompt: '看看好不好看',
        },
        {
          checkpoint_key: 'pick_style',
          kind: 'direction',
          title: '挑个方向',
          prompt: 'A 还是 B',
        },
        {
          checkpoint_key: 'custom_check',
          kind: 'custom',
          title: '自定义确认',
          prompt: '请确认',
        },
        {
          checkpoint_key: 'pay_check',
          kind: 'spend',
          title: '确认花费',
          prompt: '这一步会产生花费',
          spend: { amount: 1, currency: 'USD', target: 'Bookshop', quote_ref: 'quote-1' },
        },
      ]) {
        const result = await tool.execute(
          input,
          executeOpts(`tc_${String(input['checkpoint_key'])}`),
        );
        expect(result['awaiting_checkpoint']).toBe(true);
        expect(result['auto_approved']).toBeUndefined();
      }
      const audits = (
        db
          .prepare(
            "SELECT COUNT(*) AS n FROM audit_logs WHERE action = 'checkpoint.auto_passed' AND target_ref = ?",
          )
          .get(run.id) as { n: number }
      ).n;
      expect(audits).toBe(0);
    } finally {
      db.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('fails closed on legacy, partial, or malformed persisted external-commitment markers', () => {
    const db = openAiloraDatabase({ dbPath: ':memory:' });
    try {
      runMigrations(db);
      const brief: MutableBrief = {
        deliverable_count: 1,
        artifact_kind: 'static_html',
        artifact_kinds: ['static_html'],
        human_judgment_criteria: ['确认'],
      };
      const run = spawnAppRun(db, 'external-markers', brief);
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

      for (const fields of [
        {
          route_rule_id: 'R-EXT-01',
          verification_route: 'external_commitment',
          route_reason_codes_json: '[]',
          verification_brief_json: JSON.stringify({ external_commitment: false }),
        },
        {
          route_rule_id: 'R-EVAL-01',
          verification_route: 'independent_eval',
          route_human_checkpoint_reasons_json: '[]',
          route_reason_codes_json: JSON.stringify(['external_commitment']),
          verification_brief_json: JSON.stringify({ external_commitment: false }),
        },
        {
          route_rule_id: 'R-EVAL-01',
          verification_route: 'independent_eval',
          route_human_checkpoint_reasons_json: '{}',
          route_reason_codes_json: '[]',
          verification_brief_json: JSON.stringify({ external_commitment: false }),
        },
        {
          route_rule_id: 'R-EVAL-01',
          verification_route: 'independent_eval',
          route_human_checkpoint_reasons_json: '[]',
          route_reason_codes_json: '[]',
          verification_brief_json: JSON.stringify({ external_commitment: 'yes' }),
        },
      ]) {
        setRunFields(fields);
        expect(runHasExternalCommitment(db, run.id)).toBe(true);
        expect(gate().kind).toBe('suspend');
      }
    } finally {
      db.close();
    }
  });

  it('never overrides prior pending, changes_requested, or rejected checkpoint decisions', () => {
    const db = openAiloraDatabase({ dbPath: ':memory:' });
    try {
      runMigrations(db);
      const brief: MutableBrief = {
        deliverable_count: 1,
        artifact_kind: 'static_html',
        artifact_kinds: ['static_html'],
        human_checkpoints: [{ id: 'look_check', kind: 'aesthetic', title: '观感', required: true }],
      };
      const run = spawnAppRun(db, 'prior-negative-declared', brief);
      const gateParams = {
        db,
        run,
        brief,
        routeDecision: deriveRouteDecision(brief),
        artifacts: [BASE_ARTIFACT],
        allEvidence: [],
        workspaceSubdir: `tasks/${run.id}`,
      };

      const insertDecision = (
        id: string,
        key: string,
        kind: 'aesthetic' | 'delivery',
        status: 'pending' | 'changes_requested' | 'rejected' | 'approved' | 'cancelled',
        createdAt: string,
      ) => {
        db.prepare(
          `INSERT INTO human_checkpoints (
             id, run_id, thread_id, card_message_id, checkpoint_key, kind, title, prompt,
             evidence_json, allow_comment, status, spend_json, payment_request_json, created_at, updated_at
           ) VALUES (?, ?, 'thread_main', ?, ?, ?, '需确认', '请确认', '[]', 1, ?, '{}', '{}', ?, ?)`,
        ).run(id, run.id, `msg_${id}`, key, kind, status, createdAt, createdAt);
      };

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

      // Latest cancelled row allows a fresh human question with the same key.
      insertDecision(
        'chk_cancel_latest',
        'look_check',
        'aesthetic',
        'cancelled',
        '2026-12-22T14:22:00.000Z',
      );
      expect(resolveHumanDeliveryGate(gateParams).kind).toBe('suspend');

      // An approved declared checkpoint satisfies only the declared portion.
      insertDecision(
        'chk_approved_latest',
        'look_check',
        'aesthetic',
        'approved',
        '2026-12-22T14:23:00.000Z',
      );
      const approved = resolveHumanDeliveryGate(gateParams);
      expect(approved.kind).toBe('satisfied');
      expect(approved.approvedCheckpointIds).toEqual(['chk_approved_latest']);
    } finally {
      db.close();
    }
  });

  it('keeps merged delivery decisions stable and satisfied after approval', () => {
    const db = openAiloraDatabase({ dbPath: ':memory:' });
    try {
      runMigrations(db);
      const brief: MutableBrief = {
        deliverable_count: 1,
        artifact_kind: 'static_html',
        artifact_kinds: ['static_html'],
        human_judgment_criteria: ['确认交付观感'],
        human_checkpoints: [
          { id: 'delivery_review', kind: 'delivery', title: '确认交付', required: true },
        ],
      };
      const run = spawnAppRun(db, 'merged-delivery', brief);
      const gateParams = {
        db,
        run,
        brief,
        routeDecision: deriveRouteDecision(brief),
        artifacts: [BASE_ARTIFACT],
        allEvidence: [],
        workspaceSubdir: `tasks/${run.id}`,
      };
      const key = resolveHumanDeliveryGate(gateParams).request?.checkpoint_key;
      expect(key).toMatch(/^delivery:/);
      if (!key) throw new Error('expected merged delivery key');
      db.prepare(
        `INSERT INTO human_checkpoints (
           id, run_id, thread_id, card_message_id, checkpoint_key, kind, title, prompt,
           evidence_json, allow_comment, status, spend_json, payment_request_json, created_at, updated_at
         ) VALUES ('chk_delivery_ok', ?, 'thread_main', 'msg_chk_delivery_ok', ?, 'delivery', '确认交付', '请确认', '[]', 1, 'approved', '{}', '{}', ?, ?)`,
      ).run(run.id, key, '2026-12-22T15:10:00.000Z', '2026-12-22T15:10:00.000Z');
      const satisfied = resolveHumanDeliveryGate(gateParams);
      expect(satisfied.kind).toBe('satisfied');
      expect(satisfied.checkpointId).toBe('chk_delivery_ok');
      expect(satisfied.approvedCheckpointIds).toEqual(['chk_delivery_ok']);
    } finally {
      db.close();
    }
  });
});

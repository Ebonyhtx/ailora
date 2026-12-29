import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { MockLanguageModelV4 } from 'ai/test';
import { describe, expect, it } from 'vitest';
import {
  buildVerificationBrief,
  deriveRouteDecision,
  type BrowserSessionPort,
} from '@ailora/protocol';
import { ApprovalGate, AutonomyGrantStore } from '../approval/index.js';
import {
  isRunExternalCommitmentPreapproved,
  resolveLocalHumanGatePolicy,
} from '../config/system-meta.js';
import { openAiloraDatabase, runMigrations } from '../db/index.js';
import { ModelGateway } from '../llm/index.js';
import { RunStore } from '../orchestrator/index.js';
import {
  canonicalKindForArtifact,
  collectArtifacts,
  inferCanonicalKind,
  validateExpectedManifest,
  type CollectedArtifact,
} from '../orchestrator/acceptance/artifacts.js';
import { resolveHumanDeliveryGate } from '../orchestrator/acceptance/human-gate.js';
import { pickEvaluatorTier, runAcceptancePipeline } from '../orchestrator/acceptance/index.js';
import { shouldEscalateRepairToDeep } from '../orchestrator/acceptance/repair.js';
import { reconcileRoute } from '../orchestrator/acceptance/route.js';
import { SealedVault, SecretRedactor } from '../vault/index.js';
import { WatchObserver } from '../watch/index.js';
import { BuiltinGeneralWorkerAdapter } from '../worker/index.js';

type MockResponse = Awaited<ReturnType<MockLanguageModelV4['doGenerate']>>;

const USAGE = {
  inputTokens: { total: 20, noCache: 20, cacheRead: 0, cacheWrite: 0 },
  outputTokens: { total: 8, text: 8, reasoning: 0 },
};

function toolResponse(toolName: string, input: unknown, id = `tc_${toolName}`): MockResponse {
  return {
    content: [
      {
        type: 'tool-call',
        toolCallId: id,
        toolName,
        input: JSON.stringify(input),
      },
    ],
    finishReason: { unified: 'tool-calls', raw: 'tool-calls' },
    usage: USAGE,
    warnings: [],
  };
}

function createTestDb() {
  const db = openAiloraDatabase({ dbPath: ':memory:' });
  runMigrations(db);
  const nowIso = new Date().toISOString();
  db.prepare(
    `INSERT OR IGNORE INTO devices (id, name, platform, public_key, token_hash, last_seen_at, created_at)
     VALUES ('dev_owner', 'Desk Browser', 'web', 'pk-owner', 'hash-owner', ?, ?)`,
  ).run(nowIso, nowIso);
  return db;
}

function spawnRunWithBrief(
  store: RunStore,
  key: string,
  brief: NonNullable<Parameters<RunStore['spawnRun']>[0]['verification_brief']>,
  criteria: readonly string[] = [],
) {
  return store.spawnRun({
    schema_version: '1.0',
    idempotency_key: key,
    trace_id: `tr_${key}`,
    thread_id: 'thread_main',
    session_key: 'ailora:web:thread_main',
    title: `Task ${key}`,
    intent: `Complete ${key}`,
    acceptance_criteria: [...criteria],
    mode: 'react',
    credential_scope: [],
    constraints: { max_rounds: 6, max_cost_usd: 1.0, timeout_ms: 60_000, durability: 'async' },
    input_refs: [],
    verification_brief: brief,
  }).run;
}

describe('ADR-0116 E1/E2: source_code inference & host-verified reconcileRoute promotions', () => {
  it('infers source_code across common code extensions & library_items worker_source_path tags', () => {
    for (const file of [
      'src/app.ts',
      'ui/view.tsx',
      'lib/helper.js',
      'scripts/worker.py',
      'cmd/main.go',
      'src/lib.rs',
      'db/schema.sql',
      'config/app.yaml',
    ]) {
      expect(
        inferCanonicalKind({
          artifactKind: 'file',
          mimeType: 'text/plain',
          title: file,
          path: file,
        }),
        file,
      ).toBe('source_code');
    }
    // Non-code formats stay untouched
    expect(
      inferCanonicalKind({ artifactKind: 'file', mimeType: 'text/plain', path: 'notes.txt' }),
    ).toBe('plain_text_document');
    expect(
      inferCanonicalKind({ artifactKind: 'file', mimeType: 'text/markdown', path: 'a.md' }),
    ).toBe('markdown_document');
    expect(
      inferCanonicalKind({ artifactKind: 'file', mimeType: 'text/html', path: 'app.html' }),
    ).toBe('static_html');
    expect(inferCanonicalKind({ artifactKind: 'file', path: 'fix.patch' })).toBe('code_patch');

    const db = createTestDb();
    const dir = mkdtempSync(join(tmpdir(), 'ailora-adr0116-collect-'));
    try {
      const store = new RunStore(db);
      const run = spawnRunWithBrief(store, 'collect-source', {
        deliverable_count: 1,
        artifact_kind: 'source_code',
        artifact_kinds: ['source_code'],
      });
      mkdirSync(join(dir, 'library'), { recursive: true });
      writeFileSync(join(dir, 'library', 'lib_code_1.bin'), 'export const x: number = 1;\n');
      db.prepare(
        `INSERT INTO library_items (
           id, source_run_id, title, artifact_kind, mime_type, content_hash,
           storage_path, bytes, tags_json, created_at
         ) VALUES (?, ?, 'Helper module', 'file', 'text/plain', 'hash1', 'library/lib_code_1.bin', 28, ?, ?)`,
      ).run(
        'lib_code_1',
        run.id,
        JSON.stringify(['worker_deliverable', 'worker_source_path:src/helper.ts']),
        new Date().toISOString(),
      );

      const collected = collectArtifacts({
        db,
        dataDir: dir,
        runId: run.id,
        workspaceSubdir: `tasks/${run.id}`,
        resArtifacts: [],
        includeTree: false,
      });
      expect(collected).toHaveLength(1);
      expect(collected[0]?.kind).toBe('source_code');
      expect(collected[0]?.sourcePath).toBe('src/helper.ts');
      expect(canonicalKindForArtifact(collected[0]!)).toBe('source_code');

      const routed = reconcileRoute({
        db,
        run,
        criteria: ['类型检查通过'],
        brief: {
          deliverable_count: 1,
          artifact_kind: 'source_code',
          artifact_kinds: ['source_code'],
        },
        artifacts: collected,
      });
      expect(routed.route).toBe('independent_eval');
      expect(routed.matched_rule_id).toBe('R-EVAL-01');
      expect(routed.artifact_kind).toBe('source_code');
      expect(routed.reason_codes).toContain('artifact_kind_not_allowlisted');
    } finally {
      db.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('promotes R-EVAL-FC-01 to Layer-1 R-SURFACE-01 for smoke-verified HTML and homogeneous surface docs, and to R-NONE-01 for 0-artifact runs', () => {
    const db = createTestDb();
    try {
      const store = new RunStore(db);

      // 1) R-EVAL-FC-01 (unknown brief kind) + single-file HTML + browserSmokeVerified -> R-SURFACE-01
      const htmlBrief = {
        deliverable_count: 1,
        artifact_kind: 'interactive_widget',
        artifact_kinds: ['interactive_widget'],
      };
      const htmlRun = spawnRunWithBrief(store, 'fc-html', htmlBrief, ['计时器点击开始后倒计时']);
      expect(htmlRun.route_rule_id).toBe('R-EVAL-FC-01');
      const htmlArtifact: CollectedArtifact = {
        artifactId: 'art_html_1',
        title: 'timer.html',
        kind: 'static_html',
        artifactKind: 'html_preview',
        mimeType: 'text/html',
        pathRef: 'tasks/fc/timer.html',
        bytes: 4096,
      };
      const promotedHtml = reconcileRoute({
        db,
        run: htmlRun,
        criteria: ['计时器点击开始后倒计时'],
        brief: htmlBrief,
        artifacts: [htmlArtifact],
        browserSmokeVerified: true,
      });
      expect(promotedHtml.route).toBe('surface_only');
      expect(promotedHtml.matched_rule_id).toBe('R-SURFACE-01');
      expect(promotedHtml.reason_codes).toContain('verified_single_html_fast_track');
      expect(validateExpectedManifest(htmlBrief, promotedHtml, [htmlArtifact]).valid).toBe(true);

      // 2) R-EVAL-FC-01 (unknown brief kind) + homogeneous markdown docs -> R-SURFACE-01
      const docBrief = {
        deliverable_count: 2,
        artifact_kinds: ['report_doc', 'report_doc'],
      };
      const docRun = spawnRunWithBrief(store, 'fc-docs', docBrief, ['包含核心结论']);
      expect(docRun.route_rule_id).toBe('R-EVAL-FC-01');
      const mdArtifacts: CollectedArtifact[] = [
        {
          artifactId: 'art_md_1',
          title: 'part1.md',
          kind: 'markdown_document',
          artifactKind: 'markdown',
          mimeType: 'text/markdown',
          bytes: 512,
        },
        {
          artifactId: 'art_md_2',
          title: 'part2.md',
          kind: 'markdown_document',
          artifactKind: 'markdown',
          mimeType: 'text/markdown',
          bytes: 640,
        },
      ];
      const promotedDocs = reconcileRoute({
        db,
        run: docRun,
        criteria: ['包含核心结论'],
        brief: docBrief,
        artifacts: mdArtifacts,
      });
      expect(promotedDocs.route).toBe('surface_only');
      expect(promotedDocs.matched_rule_id).toBe('R-SURFACE-01');
      expect(promotedDocs.reason_codes).toContain('surface_only_multi_artifact');
      expect(validateExpectedManifest(docBrief, promotedDocs, mdArtifacts).valid).toBe(true);

      // 3) Legacy/persisted R-EVAL-FC-01 with 0 actual artifacts and no deep/external/human flags -> R-NONE-01
      const zeroRun = spawnRunWithBrief(store, 'fc-zero', { deliverable_count: 0 }, [
        '调研结论准确',
      ]);
      // Simulate pre-ADR-0116 persisted R-EVAL-FC-01 on a 0-artifact research run
      db.prepare(
        `UPDATE runs
         SET verification_route = 'independent_eval',
             route_rule_id = 'R-EVAL-FC-01',
             route_reason_codes_json = '["incomplete_manifest"]',
             route_human_checkpoint_required = 0,
             route_human_checkpoint_reasons_json = '[]'
         WHERE id = ?`,
      ).run(zeroRun.id);
      const zeroReconciled = reconcileRoute({
        db,
        run: store.requireRun(zeroRun.id),
        criteria: ['调研结论准确'],
        brief: { deliverable_count: 0 },
        artifacts: [],
      });
      expect(zeroReconciled.route).toBe('none');
      expect(zeroReconciled.matched_rule_id).toBe('R-NONE-01');
      expect(zeroReconciled.human_checkpoint_required).toBe(false);
    } finally {
      db.close();
    }
  });

  it('never downgrades when verify_depth=deep, is_app_bundle=true, flagsComplex=true, or external_commitment is unapproved', () => {
    const db = createTestDb();
    try {
      const store = new RunStore(db);
      const htmlArtifact: CollectedArtifact = {
        artifactId: 'art_html',
        title: 'app.html',
        kind: 'static_html',
        artifactKind: 'html_preview',
        mimeType: 'text/html',
        bytes: 2048,
      };
      const bundleArtifact: CollectedArtifact = {
        ...htmlArtifact,
        artifactId: 'art_bundle',
        presentationSurface: 'app_bundle',
      };
      const mdArtifact: CollectedArtifact = {
        artifactId: 'art_md',
        title: 'notes.md',
        kind: 'markdown_document',
        artifactKind: 'markdown',
        mimeType: 'text/markdown',
        bytes: 512,
      };

      // verify_depth = 'deep'
      const deepRun = spawnRunWithBrief(store, 'guard-deep', {
        deliverable_count: 1,
        artifact_kind: 'unknown_widget',
        verify_depth: 'deep',
      });
      expect(
        reconcileRoute({
          db,
          run: deepRun,
          criteria: [],
          brief: { deliverable_count: 1, artifact_kind: 'unknown_widget', verify_depth: 'deep' },
          artifacts: [htmlArtifact],
          browserSmokeVerified: true,
        }).route,
      ).toBe('independent_eval');

      // is_app_bundle = true
      const bundleRun = spawnRunWithBrief(store, 'guard-bundle', {
        deliverable_count: 1,
        artifact_kind: 'static_html',
      });
      expect(
        reconcileRoute({
          db,
          run: bundleRun,
          criteria: [],
          brief: { deliverable_count: 1, artifact_kind: 'static_html' },
          artifacts: [bundleArtifact],
          browserSmokeVerified: true,
        }).route,
      ).toBe('independent_eval');

      // flagsComplex = true
      const complexRun = spawnRunWithBrief(store, 'guard-flags', {
        deliverable_count: 1,
        artifact_kind: 'unknown_doc',
        flags: { external_fact_check: true },
      });
      expect(
        reconcileRoute({
          db,
          run: complexRun,
          criteria: [],
          brief: {
            deliverable_count: 1,
            artifact_kind: 'unknown_doc',
            flags: { external_fact_check: true },
          },
          artifacts: [mdArtifact],
        }).route,
      ).toBe('independent_eval');

      // unapproved external_commitment = true
      const extRun = spawnRunWithBrief(store, 'guard-ext', {
        deliverable_count: 1,
        artifact_kind: 'markdown_document',
        external_commitment: true,
      });
      const extRoute = reconcileRoute({
        db,
        run: extRun,
        criteria: [],
        brief: {
          deliverable_count: 1,
          artifact_kind: 'markdown_document',
          external_commitment: true,
        },
        artifacts: [mdArtifact],
        externalCommitmentPreapproved: false,
      });
      expect(extRoute.matched_rule_id).toBe('R-EVAL-EXT-01');
      expect(extRoute.human_checkpoint_required).toBe(true);
    } finally {
      db.close();
    }
  });

  it('decouples preapprovedExternal from artifacts.length === 0 in reconcileRoute', () => {
    const db = createTestDb();
    try {
      const store = new RunStore(db);
      const mdArtifact: CollectedArtifact = {
        artifactId: 'art_summary',
        title: 'summary.md',
        kind: 'markdown_document',
        artifactKind: 'markdown',
        mimeType: 'text/markdown',
        bytes: 320,
      };
      const codeArtifact: CollectedArtifact = {
        artifactId: 'art_code',
        title: 'client.ts',
        kind: 'source_code',
        artifactKind: 'file',
        mimeType: 'text/plain',
        pathRef: 'src/client.ts',
        bytes: 512,
      };
      const imgArtifact: CollectedArtifact = {
        artifactId: 'art_img',
        title: 'banner.png',
        kind: 'image_png',
        artifactKind: 'media',
        mimeType: 'image/png',
        bytes: 2048,
      };

      // Pre-approved external action + single local markdown summary (+ non-blocking human criteria) -> R-SURFACE-01, no human gate
      const runDoc = spawnRunWithBrief(store, 'preapproved-doc', {
        deliverable_count: 1,
        artifact_kind: 'markdown_document',
        external_commitment: true,
        human_judgment_criteria: ['语气自然得体'],
      });
      expect(runDoc.route_rule_id).toBe('R-EVAL-EXT-01');
      expect(runDoc.route_human_checkpoint_required).toBe(1);
      const docRes = reconcileRoute({
        db,
        run: runDoc,
        criteria: ['已发送邮件并记录纪要'],
        brief: {
          deliverable_count: 1,
          artifact_kind: 'markdown_document',
          external_commitment: true,
          human_judgment_criteria: ['语气自然得体'],
        },
        artifacts: [mdArtifact],
        externalCommitmentPreapproved: true,
      });
      expect(docRes.route).toBe('surface_only');
      expect(docRes.matched_rule_id).toBe('R-SURFACE-01');
      expect(docRes.human_checkpoint_required).toBe(false);
      expect(docRes.human_checkpoint_reasons).toEqual([]);

      // Pre-approved external action + source_code deliverable -> R-EVAL-01 (NOT R-EVAL-EXT-01), no external human gate
      const runCode = spawnRunWithBrief(store, 'preapproved-code', {
        deliverable_count: 1,
        artifact_kind: 'source_code',
        external_commitment: true,
      });
      const codeRes = reconcileRoute({
        db,
        run: runCode,
        criteria: [],
        brief: {
          deliverable_count: 1,
          artifact_kind: 'source_code',
          external_commitment: true,
        },
        artifacts: [codeArtifact],
        externalCommitmentPreapproved: true,
      });
      expect(codeRes.route).toBe('independent_eval');
      expect(codeRes.matched_rule_id).toBe('R-EVAL-01');
      expect(codeRes.human_checkpoint_required).toBe(false);

      // Pre-approved external action + actual image deliverable -> drops external_commitment, keeps human_only_artifact_kind
      const runImg = spawnRunWithBrief(store, 'preapproved-img', {
        deliverable_count: 1,
        artifact_kind: 'image_png',
        external_commitment: true,
      });
      const imgRes = reconcileRoute({
        db,
        run: runImg,
        criteria: [],
        brief: {
          deliverable_count: 1,
          artifact_kind: 'image_png',
          external_commitment: true,
        },
        artifacts: [imgArtifact],
        externalCommitmentPreapproved: true,
      });
      expect(imgRes.matched_rule_id).toBe('R-EVAL-01');
      expect(imgRes.human_checkpoint_required).toBe(true);
      expect(imgRes.human_checkpoint_reasons).toEqual(['human_only_artifact_kind']);
    } finally {
      db.close();
    }
  });
});

describe('ADR-0116 E3: orthogonal human gate & generalized preapprovedExternal', () => {
  it('never blocks pure local reversible deliverables on standalone human_judgment_criteria or style_notes, while blocking actual human-only media', () => {
    expect(
      resolveLocalHumanGatePolicy({
        hasExternalCommitment: false,
        hasSpend: false,
        declaredCheckpointCount: 0,
        humanJudgmentCriteriaCount: 3,
        hasHumanOnlyArtifactKind: false,
        routeNeedsHuman: false,
      }),
    ).toEqual({
      human_required: false,
      auto_deliver_allowed: true,
      reason: 'local_no_human_judgment',
    });

    const db = createTestDb();
    try {
      const store = new RunStore(db);
      const htmlArtifact: CollectedArtifact = {
        artifactId: 'art_local_html',
        title: 'timer.html',
        kind: 'static_html',
        artifactKind: 'static_html',
        libraryItemId: 'lib_local_html',
        mimeType: 'text/html',
        bytes: 1500,
        sha256: 'b'.repeat(64),
      };
      const localBrief = {
        deliverable_count: 1,
        artifact_kind: 'static_html',
        artifact_kinds: ['static_html'],
        style_notes: ['纸面温暖色调', '圆角克制'],
        human_judgment_criteria: ['整体观感舒适', '排版清晰'],
      };
      const run = spawnRunWithBrief(store, 'local-aesthetic', localBrief);
      const gateWithArtifact = resolveHumanDeliveryGate({
        db,
        run,
        brief: localBrief,
        routeDecision: deriveRouteDecision(localBrief),
        artifacts: [htmlArtifact],
        allEvidence: [],
        workspaceSubdir: `tasks/${run.id}`,
      });
      expect(gateWithArtifact.kind).toBe('auto_approved');
      expect(gateWithArtifact.autoApprovedKeys).toEqual(['local_no_human_judgment']);

      const gateNoArtifact = resolveHumanDeliveryGate({
        db,
        run,
        brief: localBrief,
        routeDecision: deriveRouteDecision(localBrief),
        artifacts: [],
        allEvidence: [],
        workspaceSubdir: `tasks/${run.id}`,
      });
      expect(gateNoArtifact.kind).toBe('none');

      // Actual image/PDF/audio/video deliverables ALWAYS block even if brief omitted human-only kind
      for (const media of [
        { title: 'poster.png', kind: 'image_png', mimeType: 'image/png' },
        { title: 'deck.pdf', kind: 'pdf_document', mimeType: 'application/pdf' },
        { title: 'voice.mp3', kind: 'audio_file', mimeType: 'audio/mpeg' },
        { title: 'demo.mp4', kind: 'video_file', mimeType: 'video/mp4' },
      ] as const) {
        const mediaArtifact: CollectedArtifact = {
          artifactId: `art_${media.kind}`,
          title: media.title,
          kind: media.kind,
          artifactKind: 'file',
          libraryItemId: `lib_${media.kind}`,
          mimeType: media.mimeType,
          bytes: 4096,
          sha256: 'c'.repeat(64),
        };
        const mediaGate = resolveHumanDeliveryGate({
          db,
          run,
          brief: {
            deliverable_count: 1,
            artifact_kind: 'markdown_document',
            human_judgment_criteria: ['画面风格自然'],
          },
          routeDecision: deriveRouteDecision({
            deliverable_count: 1,
            artifact_kind: 'markdown_document',
          }),
          artifacts: [mediaArtifact],
          allEvidence: [],
          workspaceSubdir: `tasks/${run.id}`,
        });
        expect(mediaGate.kind, media.kind).toBe('suspend');
        expect(mediaGate.request?.prompt).toContain('画面风格自然');
      }
    } finally {
      db.close();
    }
  });

  it('generalizes isRunExternalCommitmentPreapproved across email, github, http, mcp:*, and browser while keeping BLOCK-5 fail-closed', () => {
    const db = createTestDb();
    try {
      const store = new RunStore(db);
      const gateStore = new ApprovalGate(db);
      const grantStore = new AutonomyGrantStore(db);
      const nowIso = new Date().toISOString();

      // 1) GitHub PR backed solely by real ApprovalGate flow (no hand-inserted fake capabilities rows) + local report.md
      const ghRun = spawnRunWithBrief(
        store,
        'preapproved-github',
        buildVerificationBrief({
          deliverableCount: 1,
          artifactKind: 'markdown_document',
          externalCommitment: true,
        }),
      );
      const ghReq = gateStore.createPendingApproval({
        runId: ghRun.id,
        cardMessageId: 'msg_gh_pr',
        connector: 'github',
        destination: 'api.github.com',
        useCase: 'github_create_pr',
        impactSummary: 'Open pull request',
        riskTier: 'high',
      });
      gateStore.decideApproval(ghReq.id, {
        decision: 'approve',
        decided_by_device_id: 'dev_owner',
      });
      // Approved but NOT yet consumed must fail closed.
      expect(isRunExternalCommitmentPreapproved(db, ghRun.id)).toBe(false);
      gateStore.verifyAndConsumeGrant(ghReq.id, {
        connector: 'github',
        destination: 'api.github.com',
        use_case: 'github_create_pr',
        run_id: ghRun.id,
        risk_tier: 'high',
        actor: 'capabilities:github-connector',
      });
      // Read-only web_fetch_policy auto-allow on the same run must not break preapproval
      db.prepare(
        `INSERT INTO audit_logs (id, actor, plane, action, target_ref, metadata_json, timestamp)
         VALUES ('aud_web_read', 'worker:builtin', 'approval', 'permission.auto_allowed', ?, ?, ?)`,
      ).run(
        ghRun.id,
        JSON.stringify({
          run_id: ghRun.id,
          connector: 'http',
          use_case: 'worker_web_fetch',
          policy: 'web_fetch_policy',
          reason_code: 'web_fetch_policy_auto',
        }),
        nowIso,
      );
      expect(isRunExternalCommitmentPreapproved(db, ghRun.id)).toBe(true);
      // Human delivery gate with a local summary artifact auto-delivers without duplicate confirmation
      const ghGate = resolveHumanDeliveryGate({
        db,
        run: store.requireRun(ghRun.id),
        brief: {
          deliverable_count: 1,
          artifact_kind: 'markdown_document',
          external_commitment: true,
        },
        routeDecision: reconcileRoute({
          db,
          run: store.requireRun(ghRun.id),
          criteria: [],
          brief: {
            deliverable_count: 1,
            artifact_kind: 'markdown_document',
            external_commitment: true,
          },
          artifacts: [
            {
              artifactId: 'art_gh_md',
              title: 'pr-summary.md',
              kind: 'markdown_document',
              artifactKind: 'markdown',
              mimeType: 'text/markdown',
              bytes: 180,
            },
          ],
          externalCommitmentPreapproved: true,
        }),
        artifacts: [
          {
            artifactId: 'art_gh_md',
            title: 'pr-summary.md',
            kind: 'markdown_document',
            artifactKind: 'markdown',
            mimeType: 'text/markdown',
            bytes: 180,
          },
        ],
        allEvidence: [],
        workspaceSubdir: `tasks/${ghRun.id}`,
      });
      expect(ghGate.kind).toBe('auto_approved');

      // 1b) Mutating http, mcp:*, and mutating browser single-use approvals via real ApprovalGate flow
      for (const sample of [
        {
          key: 'preapproved-http-post',
          connector: 'http',
          destination: 'https://api.example.com/webhooks',
          useCase: 'http_post',
        },
        {
          key: 'preapproved-mcp-once',
          connector: 'mcp:github',
          destination: 'github.com/org/repo',
          useCase: 'create_issue',
        },
        {
          key: 'preapproved-browser-click',
          connector: 'browser',
          destination: 'https://portal.example.com/submit',
          useCase: 'browser_click',
        },
      ] as const) {
        const sampleRun = spawnRunWithBrief(
          store,
          sample.key,
          buildVerificationBrief({ deliverableCount: 0, externalCommitment: true }),
        );
        const sampleReq = gateStore.createPendingApproval({
          runId: sampleRun.id,
          cardMessageId: `msg_${sample.key}`,
          connector: sample.connector,
          destination: sample.destination,
          useCase: sample.useCase,
          impactSummary: `Execute ${sample.useCase}`,
          riskTier: 'medium',
        });
        gateStore.decideApproval(sampleReq.id, {
          decision: 'approve',
          decided_by_device_id: 'dev_owner',
        });
        expect(
          isRunExternalCommitmentPreapproved(db, sampleRun.id),
          `${sample.key} unconsumed`,
        ).toBe(false);
        gateStore.verifyAndConsumeGrant(sampleReq.id, {
          connector: sample.connector,
          destination: sample.destination,
          use_case: sample.useCase,
          run_id: sampleRun.id,
          risk_tier: 'medium',
          actor: 'worker:builtin',
        });
        expect(isRunExternalCommitmentPreapproved(db, sampleRun.id), sample.key).toBe(true);
      }

      // Adding a second approved-but-unconsumed approval on the same run fails closed immediately
      const secondUnconsumed = gateStore.createPendingApproval({
        runId: ghRun.id,
        cardMessageId: 'msg_gh_unconsumed_2',
        connector: 'github',
        destination: 'api.github.com',
        useCase: 'github_merge_pr',
        impactSummary: 'Merge pull request',
        riskTier: 'high',
      });
      gateStore.decideApproval(secondUnconsumed.id, {
        decision: 'approve',
        decided_by_device_id: 'dev_owner',
      });
      expect(isRunExternalCommitmentPreapproved(db, ghRun.id)).toBe(false);

      // Pure read-only http approval or internal connector consumed approval must fail closed
      for (const readOnlySample of [
        {
          key: 'ro-http-fetch',
          connector: 'http',
          destination: 'https://docs.example.com',
          useCase: 'worker_web_fetch',
        },
        {
          key: 'internal-sandbox',
          connector: 'sandbox',
          destination: 'local',
          useCase: 'worker_shell_exec',
        },
      ] as const) {
        const roRun = spawnRunWithBrief(
          store,
          readOnlySample.key,
          buildVerificationBrief({ deliverableCount: 0, externalCommitment: true }),
        );
        const roReq = gateStore.createPendingApproval({
          runId: roRun.id,
          cardMessageId: `msg_${readOnlySample.key}`,
          connector: readOnlySample.connector,
          destination: readOnlySample.destination,
          useCase: readOnlySample.useCase,
          impactSummary: `Run ${readOnlySample.useCase}`,
          riskTier: 'medium',
        });
        gateStore.decideApproval(roReq.id, {
          decision: 'approve',
          decided_by_device_id: 'dev_owner',
        });
        gateStore.verifyAndConsumeGrant(roReq.id, {
          connector: readOnlySample.connector,
          destination: readOnlySample.destination,
          use_case: readOnlySample.useCase,
          run_id: roRun.id,
          risk_tier: 'medium',
          actor: 'worker:builtin',
        });
        expect(isRunExternalCommitmentPreapproved(db, roRun.id), readOnlySample.key).toBe(false);
      }

      // 2) MCP tool backed by active mcp_tool autonomy grant
      const mcpRun = spawnRunWithBrief(
        store,
        'preapproved-mcp',
        buildVerificationBrief({ deliverableCount: 0, externalCommitment: true }),
      );
      const mcpGrant = grantStore.createGrant({
        spec: {
          kind: 'mcp_tool',
          scope: { connector: 'mcp', server_id: 'slack', tool_name: 'post_message' },
          constraints: { task_id: mcpRun.id },
        },
        sourceKind: 'approval_remember',
        actorDeviceId: 'dev_owner',
      });
      db.prepare(
        `INSERT INTO audit_logs (id, actor, plane, action, target_ref, metadata_json, timestamp)
         VALUES ('aud_mcp_grant', 'capabilities:mcp-manager', 'approval', 'permission.auto_allowed', ?, ?, ?)`,
      ).run(
        mcpGrant.grant.id,
        JSON.stringify({
          run_id: mcpRun.id,
          connector: 'mcp:slack',
          use_case: 'post_message',
          kind: 'mcp_tool',
          grant_id: mcpGrant.grant.id,
        }),
        nowIso,
      );
      expect(isRunExternalCommitmentPreapproved(db, mcpRun.id)).toBe(true);
      // Revoking the grant immediately invalidates preapproval
      grantStore.revoke(mcpGrant.grant.id, 'dev_owner');
      expect(isRunExternalCommitmentPreapproved(db, mcpRun.id)).toBe(false);

      // 3) Browser site mutation backed by active site grant -> true; browser.consumption_missed -> false
      const browserMutRun = spawnRunWithBrief(
        store,
        'preapproved-browser-mut',
        buildVerificationBrief({ deliverableCount: 0, externalCommitment: true }),
      );
      const siteGrant = grantStore.createGrant({
        spec: {
          kind: 'site',
          scope: { connector: 'browser', origin: 'https://portal.example.com' },
          constraints: { task_id: browserMutRun.id, allow_external_change: true },
        },
        sourceKind: 'approval_remember',
        actorDeviceId: 'dev_owner',
      });
      db.prepare(
        `INSERT INTO audit_logs (id, actor, plane, action, target_ref, metadata_json, timestamp)
         VALUES ('aud_site_click', 'orchestrator:browser-session-manager', 'approval', 'permission.auto_allowed', ?, ?, ?)`,
      ).run(
        siteGrant.grant.id,
        JSON.stringify({
          run_id: browserMutRun.id,
          connector: 'browser',
          use_case: 'browser_click',
          kind: 'site',
          grant_id: siteGrant.grant.id,
        }),
        nowIso,
      );
      expect(isRunExternalCommitmentPreapproved(db, browserMutRun.id)).toBe(true);
      // browser.consumption_missed uses session_id as target_ref and run_id in metadata_json
      db.prepare(
        `INSERT INTO audit_logs (id, actor, plane, action, target_ref, metadata_json, timestamp)
         VALUES ('aud_browser_missed', 'orchestrator:browser-session-manager', 'approval', 'browser.consumption_missed', 'bs_sess_1', ?, ?)`,
      ).run(JSON.stringify({ run_id: browserMutRun.id, reason: 'expired' }), nowIso);
      expect(isRunExternalCommitmentPreapproved(db, browserMutRun.id)).toBe(false);

      // 4) Read-only browser_navigate approval with zero external mutation receipts fails closed (BLOCK-5 #1)
      const navOnlyRun = spawnRunWithBrief(
        store,
        'block5-nav-only',
        buildVerificationBrief({ deliverableCount: 0, externalCommitment: true }),
      );
      const navReq = gateStore.createPendingApproval({
        runId: navOnlyRun.id,
        cardMessageId: 'msg_nav',
        connector: 'browser',
        destination: 'https://example.com',
        useCase: 'browser_navigate',
        impactSummary: 'Open page',
        riskTier: 'medium',
      });
      gateStore.decideApproval(navReq.id, {
        decision: 'approve',
        decided_by_device_id: 'dev_owner',
      });
      gateStore.verifyAndConsumeGrant(navReq.id, {
        connector: 'browser',
        destination: 'https://example.com',
        use_case: 'browser_navigate',
        run_id: navOnlyRun.id,
        risk_tier: 'medium',
        actor: 'worker:builtin',
      });
      expect(isRunExternalCommitmentPreapproved(db, navOnlyRun.id)).toBe(false);

      // 5) Unbacked permission.auto_allowed without grant_id fails closed (BLOCK-5 #3)
      const unbackedRun = spawnRunWithBrief(
        store,
        'block5-unbacked',
        buildVerificationBrief({ deliverableCount: 0, externalCommitment: true }),
      );
      db.prepare(
        `INSERT INTO audit_logs (id, actor, plane, action, target_ref, metadata_json, timestamp)
         VALUES ('aud_unbacked', 'worker:builtin', 'approval', 'permission.auto_allowed', ?, ?, ?)`,
      ).run(
        unbackedRun.id,
        JSON.stringify({ run_id: unbackedRun.id, connector: 'mcp:slack', use_case: 'post_msg' }),
        nowIso,
      );
      expect(isRunExternalCommitmentPreapproved(db, unbackedRun.id)).toBe(false);

      // 6) Denied approval fails closed
      const deniedRun = spawnRunWithBrief(
        store,
        'block5-denied',
        buildVerificationBrief({ deliverableCount: 0, externalCommitment: true }),
      );
      const deniedReq = gateStore.createPendingApproval({
        runId: deniedRun.id,
        cardMessageId: 'msg_denied',
        connector: 'http',
        destination: 'api.example.com',
        useCase: 'http_post',
        impactSummary: 'POST webhook',
        riskTier: 'medium',
      });
      gateStore.decideApproval(deniedReq.id, {
        decision: 'deny',
        decided_by_device_id: 'dev_owner',
      });
      expect(isRunExternalCommitmentPreapproved(db, deniedRun.id)).toBe(false);
    } finally {
      db.close();
    }
  });
});

describe('ADR-0116 E5-Repair: Layer-0 first-repair non-escalation vs. 2nd repair / Layer-2 escalation', () => {
  it('evaluates shouldEscalateRepairToDeep cleanly across attempt 0, 1st Layer-0, 2nd Layer-0, and Layer-2 semantic repair', () => {
    const db = createTestDb();
    try {
      const store = new RunStore(db);
      const run = spawnRunWithBrief(store, 'repair-helper', {
        deliverable_count: 1,
        artifact_kind: 'static_html',
      });
      expect(
        shouldEscalateRepairToDeep({
          db,
          rootRunId: run.id,
          runId: run.id,
          defectRepairAttempts: 0,
        }),
      ).toBe(false);
      // 1st Layer-0 syntax/carrier repair -> does NOT escalate to deep
      expect(
        shouldEscalateRepairToDeep({
          db,
          rootRunId: run.id,
          runId: run.id,
          defectRepairAttempts: 1,
        }),
      ).toBe(false);
      // 2nd repair attempt -> escalates to deep
      expect(
        shouldEscalateRepairToDeep({
          db,
          rootRunId: run.id,
          runId: run.id,
          defectRepairAttempts: 2,
        }),
      ).toBe(true);
      // 1st repair after Layer-2 semantic rejection -> escalates to deep
      db.prepare(
        `INSERT INTO run_context (run_id, key, value_json, updated_at)
         VALUES (?, 'acceptance_layer2_semantic_repair_v1', ?, ?)`,
      ).run(
        run.id,
        JSON.stringify({ triggered: true, verdict: 'needs_fix' }),
        new Date().toISOString(),
      );
      expect(
        shouldEscalateRepairToDeep({
          db,
          rootRunId: run.id,
          runId: run.id,
          defectRepairAttempts: 1,
        }),
      ).toBe(true);
    } finally {
      db.close();
    }
  });

  it('selects deep tier in pickEvaluatorTier for explicit verify_depth=deep, repair escalation, and app_bundle', () => {
    const mdArtifact: CollectedArtifact = {
      artifactId: 'art_tier_md',
      title: 'report.md',
      kind: 'markdown_document',
      artifactKind: 'markdown',
      mimeType: 'text/markdown',
      bytes: 512,
    };
    const htmlArtifact: CollectedArtifact = {
      artifactId: 'art_tier_html',
      title: 'timer.html',
      kind: 'static_html',
      artifactKind: 'html_preview',
      mimeType: 'text/html',
      bytes: 2048,
    };
    const codeArtifact: CollectedArtifact = {
      artifactId: 'art_tier_code',
      title: 'helper.ts',
      kind: 'source_code',
      artifactKind: 'file',
      mimeType: 'text/plain',
      pathRef: 'src/helper.ts',
      bytes: 640,
    };
    const bundleArtifact: CollectedArtifact = {
      ...htmlArtifact,
      artifactId: 'art_tier_bundle',
      presentationSurface: 'app_bundle',
    };

    const autoDocRoute = deriveRouteDecision({
      deliverable_count: 1,
      artifact_kind: 'markdown_document',
    });
    const autoHtmlRoute = deriveRouteDecision({
      deliverable_count: 1,
      artifact_kind: 'static_html',
    });
    const autoCodeRoute = deriveRouteDecision({
      deliverable_count: 1,
      artifact_kind: 'source_code',
    });
    const deepDocRoute = deriveRouteDecision({
      deliverable_count: 1,
      artifact_kind: 'markdown_document',
      verify_depth: 'deep',
    });
    const escalatedHtmlRoute = deriveRouteDecision({
      deliverable_count: 1,
      artifact_kind: 'static_html',
      verify_depth: 'deep',
    });
    const deepCodeRoute = deriveRouteDecision({
      deliverable_count: 1,
      artifact_kind: 'source_code',
      verify_depth: 'deep',
    });

    expect(
      pickEvaluatorTier({
        artifacts: [mdArtifact],
        brief: { deliverable_count: 1, artifact_kind: 'markdown_document' },
        routeDecision: autoDocRoute,
      }),
    ).toBe('light');
    expect(
      pickEvaluatorTier({
        artifacts: [htmlArtifact],
        brief: { deliverable_count: 1, artifact_kind: 'static_html' },
        routeDecision: autoHtmlRoute,
      }),
    ).toBe('standard');
    expect(
      pickEvaluatorTier({
        artifacts: [codeArtifact],
        brief: { deliverable_count: 1, artifact_kind: 'source_code' },
        routeDecision: autoCodeRoute,
      }),
    ).toBe('standard');

    // Explicit verify_depth = 'deep' in brief always escalates to deep tier
    expect(
      pickEvaluatorTier({
        artifacts: [mdArtifact],
        brief: { deliverable_count: 1, artifact_kind: 'markdown_document', verify_depth: 'deep' },
        routeDecision: deepDocRoute,
      }),
    ).toBe('deep');
    expect(
      pickEvaluatorTier({
        artifacts: [codeArtifact],
        brief: { deliverable_count: 1, artifact_kind: 'source_code', verify_depth: 'deep' },
        routeDecision: deepCodeRoute,
      }),
    ).toBe('deep');

    // Repair escalation (explicit_deep_verification on routeDecision even with brief.verify_depth omitted) -> deep
    expect(
      pickEvaluatorTier({
        artifacts: [htmlArtifact],
        brief: { deliverable_count: 1, artifact_kind: 'static_html' },
        routeDecision: escalatedHtmlRoute,
      }),
    ).toBe('deep');
    expect(
      pickEvaluatorTier({
        artifacts: [bundleArtifact],
        brief: { deliverable_count: 1, artifact_kind: 'static_html' },
        routeDecision: autoHtmlRoute,
      }),
    ).toBe('deep');
  });

  function createPipelineHarness(handler: (options: unknown) => MockResponse) {
    const dir = mkdtempSync(join(tmpdir(), 'ailora-adr0116-repair-'));
    const db = createTestDb();
    const vault = new SealedVault(join(dir, 'vault.enc'), new SecretRedactor());
    vault.create('adr0116-repair-test-master-key-32bytes');
    vault.setSecret('cred://openai', 'sk-adr0116-fake');
    const model = new MockLanguageModelV4({
      doGenerate: async (options) => handler(options),
      doStream: async () => {
        throw new Error('unexpected stream');
      },
    });
    const gateway = new ModelGateway({
      db,
      vault,
      catalog: {
        balanced: [
          {
            provider: 'openai',
            modelId: 'adr0116-mock-balanced',
            credentialHandle: 'cred://openai',
            inputCostPer1M: 0.5,
            outputCostPer1M: 1.0,
          },
        ],
        deep: [
          {
            provider: 'openai',
            modelId: 'adr0116-mock-deep',
            credentialHandle: 'cred://openai',
            inputCostPer1M: 1.0,
            outputCostPer1M: 2.0,
          },
        ],
      },
      resolveLanguageModel: () => model,
    });
    const gatewayCalls: Array<{
      readonly tier?: string | undefined;
      readonly scenario?: string | undefined;
    }> = [];
    const origGenerateText = gateway.generateText.bind(gateway);
    gateway.generateText = (req) => {
      gatewayCalls.push({ tier: req.tier, scenario: req.scenario });
      return origGenerateText(req);
    };
    const store = new RunStore(db);
    return {
      dir,
      db,
      vault,
      gateway,
      gatewayCalls,
      store,
      cleanup() {
        vault.lock();
        db.close();
        rmSync(dir, { recursive: true, force: true });
      },
    };
  }

  const VALID_HTML =
    '<!doctype html><html><head><meta charset="utf-8"><title>Timer</title></head><body><main><button id="go" type="button">Start</button><div id="out">0</div></main><script>document.getElementById("go").addEventListener("click",()=>{document.getElementById("out").textContent="1";});</script></body></html>';
  const BROKEN_HTML =
    '<!doctype html><html><head><meta charset="utf-8"><title>Timer</title></head><body><main><button id="go" type="button">Start</button></main><script>function broken( {</script></body></html>';

  it('keeps single-file HTML on Layer-1 fast track after a single Layer-0 repair that passes host Chromium smoke', async () => {
    let evaluatorCalls = 0;
    const h = createPipelineHarness(() => {
      evaluatorCalls += 1;
      throw new Error('Clean-Room Evaluator must not run after 1st Layer-0 repair passes smoke');
    });
    try {
      const run = spawnRunWithBrief(
        h.store,
        'e5-first-l0-repair',
        {
          deliverable_count: 1,
          artifact_kind: 'static_html',
          artifact_kinds: ['static_html'],
          flags: { interactive_semantics: true },
        },
        ['点击 Start 按钮数字递增'],
      );
      h.store.transitionRun(run.id, 'running', {
        leaseOwner: 'test',
        leaseExpiresAt: new Date(Date.now() + 60_000).toISOString(),
      });
      const wsDir = join(h.dir, 'tasks', run.id);
      mkdirSync(wsDir, { recursive: true });
      const htmlPath = join(wsDir, 'timer.html');
      writeFileSync(htmlPath, BROKEN_HTML, 'utf8');

      let smokeCalls = 0;
      const browserPort = {
        verifyHtml: async () => {
          smokeCalls += 1;
          return {
            ok: true,
            verifiable: true,
            smoke_tested_in_browser: true,
            errors: [],
            warnings: [],
          };
        },
      } as unknown as BrowserSessionPort;

      let repairInvocations = 0;
      const result = await runAcceptancePipeline({
        db: h.db,
        dataDir: h.dir,
        store: h.store,
        gateway: h.gateway,
        watchObserver: new WatchObserver(h.db),
        browserPort,
        run: h.store.requireRun(run.id),
        agentRole: 'worker',
        adapter: new BuiltinGeneralWorkerAdapter(),
        adapterKind: 'builtin',
        taskMeta: {},
        workspaceSubdir: `tasks/${run.id}`,
        criteria: ['点击 Start 按钮数字递增'],
        res: {
          status: 'completed',
          summary: '初版完成',
          artifacts: [
            {
              path: `tasks/${run.id}/timer.html`,
              title: 'timer.html',
              artifactKind: 'html_preview',
              mimeType: 'text/html',
              bytes: Buffer.byteLength(BROKEN_HTML),
            },
          ],
          acceptancePassed: true,
        },
        isRoutine: false,
        abortSignal: new AbortController().signal,
        persistSummary: () => {},
        executeAttempt: async () => {
          repairInvocations += 1;
          writeFileSync(htmlPath, VALID_HTML, 'utf8');
          return {
            status: 'completed',
            summary: '已修复语法错误',
            artifacts: [
              {
                path: `tasks/${run.id}/timer.html`,
                title: 'timer.html',
                artifactKind: 'html_preview',
                mimeType: 'text/html',
                bytes: Buffer.byteLength(VALID_HTML),
              },
            ],
            acceptancePassed: true,
          };
        },
        onPresentation: async (req) => ({
          deliverToChat: true,
          action: req.runtimeAction,
          safeSummaryKey: req.runtimeSafeSummaryKey,
          presentationText: '计时器已经做好。',
          includeDeliverables: req.includeDeliverables,
        }),
      });

      expect(repairInvocations).toBe(1);
      expect(smokeCalls).toBe(1);
      expect(evaluatorCalls).toBe(0);
      expect(result.repaired).toBe(true);
      expect(result.runStatus).toBe('completed');
      expect(result.acceptanceStatus).toBe('verified_pass');
      expect(result.routeDecision.route).toBe('surface_only');
      expect(result.routeDecision.matched_rule_id).toBe('R-SURFACE-01');
      expect(result.routeDecision.reason_codes).toContain('verified_single_html_fast_track');
    } finally {
      h.cleanup();
    }
  });

  it('escalates to Layer-2 deep evaluation when defect_repair_attempts reaches 2', async () => {
    let evaluatorCalls = 0;
    const h = createPipelineHarness((options) => {
      const raw = JSON.stringify(options);
      evaluatorCalls += 1;
      const refs = [
        ...raw
          .replace(
            /<evaluator_artifact_preview_index[^>]*>[\s\S]*?<\/evaluator_artifact_preview_index>/g,
            '',
          )
          .matchAll(/ev_[0-9a-f]{24}/g),
      ].map((m) => m[0]);
      if (refs.length === 0) {
        return toolResponse('verify_browser', { steps: [] }, `tc_vbrowser_${evaluatorCalls}`);
      }
      const ref = refs[refs.length - 1]!;
      return toolResponse(
        'submit_verdict',
        {
          verdict: 'pass',
          summary: '二次修复后通过独立核验。',
          evidence_refs: [ref],
          criteria: [{ criterion: '页面正常渲染', status: 'satisfied', evidence_refs: [ref] }],
        },
        `tc_verdict_${evaluatorCalls}`,
      );
    });
    try {
      const run = spawnRunWithBrief(
        h.store,
        'e5-second-l0-repair',
        {
          deliverable_count: 1,
          artifact_kind: 'static_html',
          artifact_kinds: ['static_html'],
        },
        ['页面正常渲染'],
      );
      h.store.transitionRun(run.id, 'running', {
        leaseOwner: 'test',
        leaseExpiresAt: new Date(Date.now() + 60_000).toISOString(),
      });
      const wsDir = join(h.dir, 'tasks', run.id);
      mkdirSync(wsDir, { recursive: true });
      const htmlPath = join(wsDir, 'timer.html');
      const broken2 =
        '<!doctype html><html><head><meta charset="utf-8"><title>Timer</title></head><body><main><button id="go" type="button">Go</button></main><script>const x = [;</script></body></html>';
      writeFileSync(htmlPath, BROKEN_HTML, 'utf8');

      const browserPort = {
        verifyHtml: async () => ({
          ok: true,
          verifiable: true,
          smoke_tested_in_browser: true,
          errors: [],
          warnings: [],
        }),
        verifyArtifact: async () => ({
          ok: true,
          verifiable: true,
          url: 'http://verify.local/timer.html',
          title: 'Timer',
          console_errors: [],
          page_errors: [],
          failed_requests: [],
          screenshots: [],
          findings: [],
          page_excerpt: 'Start 0',
        }),
      } as unknown as BrowserSessionPort;

      let repairInvocations = 0;
      const result = await runAcceptancePipeline({
        db: h.db,
        dataDir: h.dir,
        store: h.store,
        gateway: h.gateway,
        watchObserver: new WatchObserver(h.db),
        browserPort,
        run: h.store.requireRun(run.id),
        agentRole: 'worker',
        adapter: new BuiltinGeneralWorkerAdapter(),
        adapterKind: 'builtin',
        taskMeta: {},
        workspaceSubdir: `tasks/${run.id}`,
        criteria: ['页面正常渲染'],
        res: {
          status: 'completed',
          summary: '初版',
          artifacts: [
            {
              path: `tasks/${run.id}/timer.html`,
              title: 'timer.html',
              artifactKind: 'html_preview',
              mimeType: 'text/html',
              bytes: Buffer.byteLength(BROKEN_HTML),
            },
          ],
          acceptancePassed: true,
        },
        isRoutine: false,
        abortSignal: new AbortController().signal,
        persistSummary: () => {},
        executeAttempt: async () => {
          repairInvocations += 1;
          const nextHtml = repairInvocations === 1 ? broken2 : VALID_HTML;
          writeFileSync(htmlPath, nextHtml, 'utf8');
          return {
            status: 'completed',
            summary: `修复第 ${repairInvocations} 次`,
            artifacts: [
              {
                path: `tasks/${run.id}/timer.html`,
                title: 'timer.html',
                artifactKind: 'html_preview',
                mimeType: 'text/html',
                bytes: Buffer.byteLength(nextHtml),
              },
            ],
            acceptancePassed: true,
          };
        },
        onPresentation: async (req) => ({
          deliverToChat: true,
          action: req.runtimeAction,
          safeSummaryKey: req.runtimeSafeSummaryKey,
          presentationText: '二次修复并核验完成。',
          includeDeliverables: req.includeDeliverables,
        }),
      });

      expect(repairInvocations).toBe(2);
      expect(evaluatorCalls).toBeGreaterThanOrEqual(1);
      expect(h.gatewayCalls.length).toBeGreaterThanOrEqual(1);
      expect(
        h.gatewayCalls.every((call) => call.tier === 'deep' && call.scenario === 'creation'),
      ).toBe(true);
      expect(result.runStatus).toBe('completed');
      expect(result.acceptanceStatus).toBe('verified_pass');
      expect(result.routeDecision.route).toBe('independent_eval');
      expect(result.routeDecision.reason_codes).toContain('explicit_deep_verification');
    } finally {
      h.cleanup();
    }
  });

  it('escalates to Layer-2 deep evaluation when a Layer-2 evaluator semantic rejection triggered the first repair', async () => {
    let evaluatorSessions = 0;
    let evaluatorCalls = 0;
    const h = createPipelineHarness((options) => {
      const raw = JSON.stringify(options);
      evaluatorCalls += 1;
      const refs = [
        ...raw
          .replace(
            /<evaluator_artifact_preview_index[^>]*>[\s\S]*?<\/evaluator_artifact_preview_index>/g,
            '',
          )
          .matchAll(/ev_[0-9a-f]{24}/g),
      ].map((m) => m[0]);
      if (refs.length === 0) {
        evaluatorSessions += 1;
        return toolResponse('verify_browser', { steps: [] }, `tc_l2_vbrowser_${evaluatorCalls}`);
      }
      const ref = refs[refs.length - 1]!;
      if (evaluatorSessions === 1) {
        return toolResponse(
          'submit_verdict',
          {
            verdict: 'needs_fix',
            summary: '缺少重置按钮，需补充。',
            evidence_refs: [ref],
            required_changes: ['补充重置按钮'],
            criteria: [{ criterion: '包含重置按钮', status: 'failed', evidence_refs: [ref] }],
          },
          `tc_l2_reject_${evaluatorCalls}`,
        );
      }
      return toolResponse(
        'submit_verdict',
        {
          verdict: 'pass',
          summary: '已补充重置按钮并核验通过。',
          evidence_refs: [ref],
          criteria: [{ criterion: '包含重置按钮', status: 'satisfied', evidence_refs: [ref] }],
        },
        `tc_l2_pass_${evaluatorCalls}`,
      );
    });
    try {
      const run = spawnRunWithBrief(
        h.store,
        'e5-l2-semantic-repair',
        {
          deliverable_count: 1,
          artifact_kind: 'static_html',
          artifact_kinds: ['static_html'],
        },
        ['包含重置按钮'],
      );
      h.store.transitionRun(run.id, 'running', {
        leaseOwner: 'test',
        leaseExpiresAt: new Date(Date.now() + 60_000).toISOString(),
      });
      const wsDir = join(h.dir, 'tasks', run.id);
      mkdirSync(wsDir, { recursive: true });
      const htmlPath = join(wsDir, 'timer.html');
      writeFileSync(htmlPath, VALID_HTML, 'utf8');
      const repairedHtml = VALID_HTML.replace(
        '<div id="out">0</div>',
        '<button id="reset" type="button">Reset</button><div id="out">0</div>',
      );

      // Attempt 0: browser smoke unavailable -> stays on Layer-2 evaluator -> evaluator returns needs_fix.
      // Attempt 1: browser smoke now succeeds -> STILL escalates to Layer-2 deep because Layer-2 triggered repair!
      let attempt = 0;
      const browserPort = {
        verifyHtml: async () => {
          if (attempt === 0) {
            return {
              ok: true,
              verifiable: false,
              smoke_tested_in_browser: false,
              errors: ['browser unavailable'],
              warnings: [],
            };
          }
          return {
            ok: true,
            verifiable: true,
            smoke_tested_in_browser: true,
            errors: [],
            warnings: [],
          };
        },
        verifyArtifact: async () => ({
          ok: true,
          verifiable: true,
          url: 'http://verify.local/timer.html',
          title: 'Timer',
          console_errors: [],
          page_errors: [],
          failed_requests: [],
          screenshots: [],
          findings: [],
          page_excerpt: attempt === 0 ? 'Start 0' : 'Start Reset 0',
        }),
      } as unknown as BrowserSessionPort;

      const result = await runAcceptancePipeline({
        db: h.db,
        dataDir: h.dir,
        store: h.store,
        gateway: h.gateway,
        watchObserver: new WatchObserver(h.db),
        browserPort,
        run: h.store.requireRun(run.id),
        agentRole: 'worker',
        adapter: new BuiltinGeneralWorkerAdapter(),
        adapterKind: 'builtin',
        taskMeta: {},
        workspaceSubdir: `tasks/${run.id}`,
        criteria: ['包含重置按钮'],
        res: {
          status: 'completed',
          summary: '初版完成',
          artifacts: [
            {
              path: `tasks/${run.id}/timer.html`,
              title: 'timer.html',
              artifactKind: 'html_preview',
              mimeType: 'text/html',
              bytes: Buffer.byteLength(VALID_HTML),
            },
          ],
          acceptancePassed: true,
        },
        isRoutine: false,
        abortSignal: new AbortController().signal,
        persistSummary: () => {},
        executeAttempt: async () => {
          attempt += 1;
          writeFileSync(htmlPath, repairedHtml, 'utf8');
          return {
            status: 'completed',
            summary: '已补充重置按钮',
            artifacts: [
              {
                path: `tasks/${run.id}/timer.html`,
                title: 'timer.html',
                artifactKind: 'html_preview',
                mimeType: 'text/html',
                bytes: Buffer.byteLength(repairedHtml),
              },
            ],
            acceptancePassed: true,
          };
        },
        onPresentation: async (req) => ({
          deliverToChat: true,
          action: req.runtimeAction,
          safeSummaryKey: req.runtimeSafeSummaryKey,
          presentationText: '补充重置按钮后核验通过。',
          includeDeliverables: req.includeDeliverables,
        }),
      });

      expect(attempt).toBe(1);
      expect(evaluatorSessions).toBe(2);
      expect(h.gatewayCalls.some((c) => c.tier === 'balanced' && c.scenario === 'quick')).toBe(
        true,
      );
      expect(h.gatewayCalls.some((c) => c.tier === 'deep' && c.scenario === 'creation')).toBe(true);
      expect(h.gatewayCalls[h.gatewayCalls.length - 1]).toEqual({
        tier: 'deep',
        scenario: 'creation',
      });
      expect(result.runStatus).toBe('completed');
      expect(result.acceptanceStatus).toBe('verified_pass');
      expect(result.routeDecision.route).toBe('independent_eval');
      expect(result.routeDecision.reason_codes).toContain('explicit_deep_verification');
    } finally {
      h.cleanup();
    }
  });
});

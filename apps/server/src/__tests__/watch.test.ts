import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  storeBundleDirectory,
  verifyStoredBundle,
  bundleSnapshotDigest,
} from '../config/bundle-static.js';
import { openAiloraDatabase, runMigrations, withImmediateTx } from '../db/index.js';
import {
  RunStore,
  enforceWatchdogFindings,
  inspectActiveRunsReadOnly,
} from '../orchestrator/index.js';
import { WatchObserver, projectRunFootprint, runCarrierFloor } from '../watch/index.js';

describe('apps/server READ-ONLY WATCH Observer (4 concerns + zero side mutations)', () => {
  it('records read-only liveness/cost findings with zero router signals while watchdog enforces loop/reopen', async () => {
    const db = openAiloraDatabase({ dbPath: ':memory:' });
    try {
      runMigrations(db);
      const store = new RunStore(db);
      const observer = new WatchObserver(db, {
        stallThresholdMs: 60_000,
        maxReopens: 3,
      });

      const run = store.spawnRun(
        {
          schema_version: '1.0',
          idempotency_key: 'watch-test-1',
          trace_id: 'tr-watch-1',
          thread_id: 'thread_main',
          session_key: 'ailora:web:thread_main',
          title: 'Stalled Looping Expensive Run',
          intent: 'Analyze workspace',
          acceptance_criteria: ['Produce summary_md'],
          mode: 'react',
          credential_scope: [],
          constraints: {
            max_rounds: 6,
            max_cost_usd: 1.0,
            timeout_ms: 600_000,
            durability: 'async',
          },
          input_refs: [],
        },
        '2026-12-12T10:00:00.000Z',
      ).run;

      store.transitionRun(run.id, 'running', {
        nowIso: '2026-12-12T10:00:01.000Z',
      });

      // Seed 3 identical steps, 85% cost, and 3 reopen checkpoints
      withImmediateTx(db, () => {
        for (let i = 1; i <= 3; i += 1) {
          db.prepare(
            `INSERT INTO run_steps (
               id, run_id, step_index, name, capability, idempotency_key,
               status, error_code, started_at, finished_at
             ) VALUES (?, ?, ?, 'fetch_url', 'http.get', ?, 'failed', 'ERR_HTTP_TIMEOUT', ?, ?)`,
          ).run(
            `step_${i}`,
            run.id,
            i,
            `k_${i}`,
            '2026-12-12T10:00:10.000Z',
            '2026-12-12T10:00:15.000Z',
          );
        }

        db.prepare(
          `INSERT INTO model_usage (
             id, run_id, plane, layer, provider, model,
             input_tokens, output_tokens, cache_read_tokens, cache_write_tokens,
             thinking_tokens, cache_status, latency_ms, cost_usd, created_at
           ) VALUES ('mu_w1', ?, 'orchestrator', 'worker', 'openai', 'gpt-4o',
                     1000, 500, 0, 0, 0, 'miss', 120, 0.85, '2026-12-12T10:00:20.000Z')`,
        ).run(run.id);

        for (let r = 1; r <= 3; r += 1) {
          db.prepare(
            `INSERT INTO run_checkpoints (
               checkpoint_id, run_id, step_index, state_json, next_step, durability, created_at
             ) VALUES (?, ?, ?, '{}', 'reopen', 'async', '2026-12-12T10:00:25.000Z')`,
          ).run(`cp_reopen_${r}`, run.id, r);
        }
      });

      const msgCountBefore = (
        db.prepare('SELECT COUNT(*) AS cnt FROM messages').get() as { cnt: number }
      ).cnt;
      const runBefore = store.requireRun(run.id);

      // WATCH records only read-only liveness/cost observations; loop/reopen belong to Watchdog.
      const firstFindings = observer.inspectAll(Date.parse('2026-12-12T10:02:30.000Z'));
      const concerns = new Set(firstFindings.map((f) => f.concern));
      expect(concerns.has('liveness')).toBe(true);
      expect(concerns.has('cost')).toBe(true);
      expect(concerns.has('progress')).toBe(false);
      expect(concerns.has('acceptance')).toBe(false);

      // Second pass at same moment deduplicates cleanly
      const secondFindings = observer.inspectAll(Date.parse('2026-12-12T10:02:30.000Z'));
      expect(secondFindings).toHaveLength(0);

      // Watchdog detects loop and reopen limit, then enforcement escalates the run.
      const loopFindings = inspectActiveRunsReadOnly(db, Date.parse('2026-12-12T10:02:30.000Z'));
      const loopReasons = loopFindings.filter((f) => f.runId === run.id).map((f) => f.reason);
      expect(loopReasons).toContain('loop_detected');
      expect(loopReasons).toContain('reopen_limit_exceeded');

      // Increase cost past 100% -> emits critical cost finding
      withImmediateTx(db, () => {
        db.prepare(
          `INSERT INTO model_usage (
             id, run_id, plane, layer, provider, model,
             input_tokens, output_tokens, cache_read_tokens, cache_write_tokens,
             thinking_tokens, cache_status, latency_ms, cost_usd, created_at
           ) VALUES ('mu_w2', ?, 'orchestrator', 'worker', 'openai', 'gpt-4o',
                     1000, 500, 0, 0, 0, 'miss', 80, 0.20, '2026-12-12T10:02:31.000Z')`,
        ).run(run.id);
      });
      const overBudgetFindings = observer.inspectAll(Date.parse('2026-12-12T10:02:32.000Z'));
      expect(
        overBudgetFindings.some((f) => f.concern === 'cost' && f.severity === 'critical'),
      ).toBe(true);

      // Strictly read-only over runs & messages
      const msgCountAfter = (
        db.prepare('SELECT COUNT(*) AS cnt FROM messages').get() as { cnt: number }
      ).cnt;
      const runAfter = store.requireRun(run.id);
      expect(msgCountAfter).toBe(msgCountBefore);
      expect(runAfter.status).toBe(runBefore.status);
      expect(runAfter.updated_at).toBe(runBefore.updated_at);

      // Dead watch.* router signals are no longer written; enforcement lives in the Watchdog.
      const routerSignals = db
        .prepare('SELECT COUNT(*) AS cnt FROM router_signals WHERE run_id = ?')
        .get(run.id) as { cnt: number };
      expect(routerSignals.cnt).toBe(0);
      expect(enforceWatchdogFindings(store, loopFindings)).toBe(1);
      expect(store.requireRun(run.id).status).toBe('escalated');

      // Carrier floor is read-only and returns not_applicable for runs without deliverables.
      const blockedAcc = await observer.inspectCarrierFloor(run.id, 'tr-acc-1');
      expect(blockedAcc.passed).toBe(true);
      expect(blockedAcc.status).toBe('not_applicable');
      expect(blockedAcc.carrier_floor_used).toBe(true);

      const cleanRun = store.spawnRun({
        schema_version: '1.0',
        idempotency_key: 'watch-clean-2',
        trace_id: 'tr-watch-2',
        thread_id: 'thread_main',
        session_key: 'ailora:web:thread_main',
        title: 'Clean Deliverable Run',
        intent: 'Write summary',
        acceptance_criteria: ['Summary present'],
        mode: 'react',
        credential_scope: [],
        constraints: { max_rounds: 3, max_cost_usd: 1.0, timeout_ms: 60_000, durability: 'async' },
        input_refs: [],
      }).run;
      store.transitionRun(cleanRun.id, 'running');
      store.transitionRun(cleanRun.id, 'completed');
      withImmediateTx(db, () => {
        db.prepare('UPDATE runs SET summary_md = ? WHERE id = ?').run(
          'Completed clean report.',
          cleanRun.id,
        );
      });
      const okAcc = await observer.inspectCarrierFloor(cleanRun.id, 'tr-acc-2', {
        expectedArtifactKind: 'markdown_document',
        artifacts: [
          {
            title: 'summary.md',
            kind: 'markdown_document',
            content: '# Summary\n\nClean report.\n',
          },
        ],
      });
      expect(okAcc.passed).toBe(true);
      expect(okAcc.status).toBe('passed');
      expect(okAcc.acceptance_evidence.length).toBeGreaterThan(0);
    } finally {
      db.close();
    }
  });

  it('runs the read-only Layer 0 carrier floor without repairing or mutating runs', async () => {
    const db = openAiloraDatabase({ dbPath: ':memory:' });
    try {
      runMigrations(db);
      const store = new RunStore(db);
      const run = store.spawnRun({
        schema_version: '1.0',
        idempotency_key: 'watch-carrier-readonly',
        trace_id: 'tr-carrier',
        thread_id: 'thread_main',
        session_key: 'ailora:web:thread_main',
        title: '载体检查',
        intent: '写文档',
        acceptance_criteria: ['正文完整'],
        mode: 'react',
        credential_scope: [],
        constraints: { max_rounds: 3, max_cost_usd: 1.0, timeout_ms: 60_000, durability: 'async' },
        input_refs: [],
      }).run;
      store.transitionRun(run.id, 'running');
      store.transitionRun(run.id, 'completed');
      const beforeRun = store.requireRun(run.id);
      const beforeMessages = (
        db.prepare('SELECT COUNT(*) AS cnt FROM messages').get() as { cnt: number }
      ).cnt;
      const observer = new WatchObserver(db);

      const ok = await observer.inspectCarrierFloor(run.id, 'tr-carrier-ok', {
        artifacts: [{ title: 'note.md', kind: 'markdown_document', content: '# 标题\n\n正文\n' }],
      });
      expect(ok.passed).toBe(true);
      expect(ok.status).toBe('passed');
      expect(ok.carrier_floor_used).toBe(true);
      expect(ok.checks.map((c) => c.check_id)).toEqual([
        'carrier.path_safe',
        'carrier.file_readable',
        'carrier.size_within_profile',
        'carrier.magic_matches',
        'carrier.snapshot_frozen',
        'carrier.surface_compatible',
        'carrier.bundle_manifest_valid',
        'carrier.static_syntax_parse',
      ]);
      expect(ok.checks.find((c) => c.check_id === 'carrier.file_readable')?.status).toBe('passed');
      expect(ok.checks.find((c) => c.check_id === 'carrier.magic_matches')?.status).toBe(
        'not_applicable',
      );

      const missing = await observer.inspectCarrierFloor(run.id, 'tr-carrier-missing', {
        artifacts: [
          { title: 'gone.md', kind: 'markdown_document', storagePath: 'library/gone.md' },
        ],
        dataDir: join(tmpdir(), 'ailora-watch-carrier-missing'),
      });
      expect(missing.passed).toBe(false);
      expect(missing.status).toBe('failed');
      expect(missing.failure_class).toBe('missing_artifact');
      expect(missing.checks.find((c) => c.check_id === 'carrier.file_readable')?.status).toBe(
        'failed',
      );
      expect(
        missing.checks.find((c) => c.check_id === 'carrier.bundle_manifest_valid')?.status,
      ).toBe('not_applicable');

      const unsafe = await runCarrierFloor({
        runId: run.id,
        targets: [
          {
            title: 'escape.md',
            kind: 'markdown_document',
            storagePath: '../../etc/passwd',
          },
        ],
        dataDir: '/tmp',
      });
      expect(unsafe.passed).toBe(false);
      expect(unsafe.checks.find((c) => c.check_id === 'carrier.path_safe')?.status).toBe('failed');

      const png = makePng(16, 16);
      const pngOk = await observer.inspectCarrierFloor(run.id, 'tr-carrier-png', {
        artifacts: [
          { title: 'poster.png', kind: 'image_png', contentBase64: png.toString('base64') },
        ],
      });
      expect(pngOk.passed).toBe(true);
      expect(pngOk.checks.find((c) => c.check_id === 'carrier.magic_matches')?.status).toBe(
        'passed',
      );
      const mismatch = await observer.inspectCarrierFloor(run.id, 'tr-carrier-mismatch', {
        artifacts: [
          { title: 'wrong.jpg', kind: 'image_jpeg', contentBase64: png.toString('base64') },
        ],
      });
      expect(mismatch.passed).toBe(false);
      expect(mismatch.failure_class).toBe('deliverable_defect');
      expect(mismatch.checks.find((c) => c.check_id === 'carrier.magic_matches')?.status).toBe(
        'failed',
      );

      const goodHtml =
        '<!doctype html><html><body><button id="b" type="button">Add</button>' +
        '<script>document.getElementById("b").addEventListener("click", function () {});</script></body></html>';
      const htmlOk = await observer.inspectCarrierFloor(run.id, 'tr-carrier-html', {
        artifacts: [{ title: 'app.html', kind: 'static_html', content: goodHtml }],
      });
      expect(htmlOk.passed).toBe(true);
      expect(htmlOk.checks.find((c) => c.check_id === 'carrier.surface_compatible')?.status).toBe(
        'passed',
      );
      expect(htmlOk.checks.find((c) => c.check_id === 'carrier.static_syntax_parse')?.status).toBe(
        'passed',
      );
      const badHtml = await observer.inspectCarrierFloor(run.id, 'tr-carrier-html-bad', {
        artifacts: [
          {
            title: 'bad.html',
            kind: 'static_html',
            content: '<!doctype html><html><body><script>const = ;</script></body></html>',
          },
        ],
      });
      expect(badHtml.passed).toBe(false);
      expect(badHtml.checks.find((c) => c.check_id === 'carrier.static_syntax_parse')?.status).toBe(
        'failed',
      );

      const afterRun = store.requireRun(run.id);
      expect(afterRun.status).toBe(beforeRun.status);
      expect(afterRun.updated_at).toBe(beforeRun.updated_at);
      expect(afterRun.summary_md).toBe(beforeRun.summary_md);
      expect(
        (db.prepare('SELECT COUNT(*) AS cnt FROM messages').get() as { cnt: number }).cnt,
      ).toBe(beforeMessages);
    } finally {
      db.close();
    }
  });

  it('fails closed on invalid/tampered app bundles, symlinks and oversized carrier files', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'ailora-watch-carrier-bundle-'));
    try {
      const sourceDir = join(dir, 'bundle-src');
      mkdirSync(join(sourceDir, 'assets'), { recursive: true });
      writeFileSync(
        join(sourceDir, 'index.html'),
        '<!doctype html><html><body><button id="go">Go</button><script type="module" src="/assets/app.js"></script></body></html>',
      );
      writeFileSync(
        join(sourceDir, 'assets/app.js'),
        'document.getElementById("go").addEventListener("click", () => console.log(1));\n',
      );
      const stored = storeBundleDirectory(dir, sourceDir);
      const bundleTarget = {
        title: 'Bundle App',
        kind: 'static_html',
        storagePath: stored.storagePath,
        presentationSurface: 'app_bundle' as const,
        bundleManifestJson: stored.manifestJson,
      };
      const valid = await runCarrierFloor({
        runId: 'run_bundle_valid',
        dataDir: dir,
        targets: [bundleTarget],
      });
      expect(valid.passed).toBe(true);
      expect(valid.checks.find((c) => c.check_id === 'carrier.bundle_manifest_valid')?.status).toBe(
        'passed',
      );
      expect(valid.checks.find((c) => c.check_id === 'carrier.surface_compatible')?.status).toBe(
        'passed',
      );
      expect(valid.checks.find((c) => c.check_id === 'carrier.static_syntax_parse')?.status).toBe(
        'passed',
      );
      expect(
        valid.checks.find((c) => c.check_id === 'carrier.snapshot_frozen')?.summary_ref,
      ).toMatch(/^snapshot_sha256:/);

      // Snapshot comparison uses the deterministic bundle digest, not directory size/id.
      const verifiedBundle = verifyStoredBundle(dir, stored.storagePath, stored.manifestJson);
      const snapshotDigest = bundleSnapshotDigest(verifiedBundle);
      const matchedDigest = await runCarrierFloor({
        runId: 'run_bundle_matched_digest',
        dataDir: dir,
        targets: [{ ...bundleTarget, sha256: snapshotDigest }],
      });
      expect(matchedDigest.passed).toBe(true);
      expect(
        matchedDigest.checks.find((c) => c.check_id === 'carrier.snapshot_frozen')?.summary_ref,
      ).toBe(`snapshot_sha256:${snapshotDigest}`);
      const mismatchedDigest = await runCarrierFloor({
        runId: 'run_bundle_mismatched_digest',
        dataDir: dir,
        targets: [{ ...bundleTarget, sha256: '0'.repeat(64) }],
      });
      expect(mismatchedDigest.passed).toBe(false);
      expect(
        mismatchedDigest.checks.find((c) => c.check_id === 'carrier.snapshot_frozen')?.status,
      ).toBe('failed');

      // Invalid manifest must fail closed across all bundle checks.
      const invalid = await runCarrierFloor({
        runId: 'run_bundle_invalid',
        dataDir: dir,
        targets: [{ ...bundleTarget, bundleManifestJson: '{}' }],
      });
      expect(invalid.passed).toBe(false);
      expect(invalid.failure_class).toBe('deliverable_defect');
      for (const checkId of [
        'carrier.file_readable',
        'carrier.size_within_profile',
        'carrier.snapshot_frozen',
        'carrier.surface_compatible',
        'carrier.bundle_manifest_valid',
        'carrier.static_syntax_parse',
      ] as const) {
        expect(invalid.checks.find((c) => c.check_id === checkId)?.status).toBe('failed');
      }

      // Tampering a CAS blob must fail verification and never report a pass.
      const indexEntry = stored.manifest.files.find((file) => file.path === 'index.html')!;
      const blobPath = join(dir, stored.storagePath, 'blobs', indexEntry.sha256);
      writeFileSync(blobPath, 'tampered', 'utf8');
      const tampered = await runCarrierFloor({
        runId: 'run_bundle_tampered',
        dataDir: dir,
        targets: [bundleTarget],
      });
      expect(tampered.passed).toBe(false);
      expect(
        tampered.checks.find((c) => c.check_id === 'carrier.bundle_manifest_valid')?.status,
      ).toBe('failed');
      expect(tampered.checks.find((c) => c.check_id === 'carrier.file_readable')?.status).toBe(
        'failed',
      );

      // Final-path symlink is rejected without following it.
      const realFile = join(dir, 'real.md');
      writeFileSync(realFile, '# real\n');
      const linkPath = join(dir, 'link.md');
      let symlinkCreated = false;
      try {
        symlinkSync(realFile, linkPath);
        symlinkCreated = true;
      } catch {
        // Windows without developer mode may lack symlink privileges.
      }
      if (symlinkCreated) {
        const linked = await runCarrierFloor({
          runId: 'run_symlink',
          dataDir: dir,
          targets: [{ title: 'link.md', kind: 'markdown_document', storagePath: 'link.md' }],
        });
        expect(linked.passed).toBe(false);
        expect(linked.checks.find((c) => c.check_id === 'carrier.path_safe')?.status).toBe(
          'failed',
        );
        expect(linked.checks.find((c) => c.check_id === 'carrier.file_readable')?.status).toBe(
          'failed',
        );
      }

      // Oversized target fails before unbounded read; remaining checks are not applicable.
      const oversizedDir = join(dir, 'library');
      mkdirSync(oversizedDir, { recursive: true });
      writeFileSync(join(oversizedDir, 'huge.html'), Buffer.alloc(1_048_577, 0x20));
      const oversized = await runCarrierFloor({
        runId: 'run_oversized',
        dataDir: dir,
        targets: [{ title: 'huge.html', kind: 'static_html', storagePath: 'library/huge.html' }],
      });
      expect(oversized.passed).toBe(false);
      expect(
        oversized.checks.find((c) => c.check_id === 'carrier.size_within_profile')?.status,
      ).toBe('failed');
      expect(
        oversized.checks.find((c) => c.check_id === 'carrier.surface_compatible')?.status,
      ).toBe('not_applicable');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('filters verifier child runs from the footprint projection', () => {
    const db = openAiloraDatabase({ dbPath: ':memory:' });
    try {
      runMigrations(db);
      const store = new RunStore(db);
      const parentRun = store.spawnRun({
        schema_version: '1.0',
        idempotency_key: 'watch-footprint-parent',
        trace_id: 'tr_fp',
        thread_id: 'thread_main',
        session_key: 'ailora:web:thread_main',
        title: '父任务',
        intent: '写文档',
        acceptance_criteria: [],
        mode: 'react',
        credential_scope: [],
        constraints: { max_rounds: 4, max_cost_usd: 1.0, timeout_ms: 60_000, durability: 'async' },
        input_refs: [],
        agent_role: 'worker',
      }).run;
      const workerChild = store.spawnRun({
        schema_version: '1.0',
        idempotency_key: 'watch-footprint-worker',
        trace_id: 'tr_fp',
        thread_id: 'thread_main',
        session_key: 'ailora:web:thread_main',
        title: '可见子任务',
        intent: '写文档',
        acceptance_criteria: [],
        mode: 'react',
        credential_scope: [],
        constraints: { max_rounds: 4, max_cost_usd: 1.0, timeout_ms: 60_000, durability: 'async' },
        input_refs: [],
        agent_role: 'worker',
      }).run;
      const verifierChild = store.spawnRun({
        schema_version: '1.0',
        idempotency_key: 'watch-footprint-verifier',
        trace_id: 'tr_fp',
        thread_id: 'thread_main',
        session_key: 'ailora:web:thread_main',
        title: '内部核验子任务',
        intent: '核验',
        acceptance_criteria: [],
        mode: 'react',
        credential_scope: [],
        constraints: { max_rounds: 4, max_cost_usd: 0.25, timeout_ms: 60_000, durability: 'async' },
        input_refs: [],
        agent_role: 'verifier',
      }).run;
      // Legacy parent-linked rows are preserved read-only; inject the links directly.
      db.prepare('UPDATE runs SET parent_run_id = ? WHERE id IN (?, ?)').run(
        parentRun.id,
        workerChild.id,
        verifierChild.id,
      );
      const projection = projectRunFootprint(db, parentRun.id);
      expect(projection).toBeTruthy();
      expect(projection?.child_runs.map((child) => child.run_id)).toEqual([workerChild.id]);
      expect(projection?.child_runs.some((child) => child.run_id === verifierChild.id)).toBe(false);
      expect(projection?.workers.some((worker) => worker.id === verifierChild.id)).toBe(false);
    } finally {
      db.close();
    }
  });

  it('projects persisted plan steps and step evidence cleanly in read-only footprint projection', () => {
    const db = openAiloraDatabase({ dbPath: ':memory:' });
    try {
      runMigrations(db);
      const store = new RunStore(db);
      const run = store.spawnRun({
        schema_version: '1.0',
        idempotency_key: 'watch-footprint-legacy-plan',
        trace_id: 'tr_fp_plan_projection',
        thread_id: 'thread_main',
        session_key: 'ailora:web:thread_main',
        title: '计划投影',
        intent: '投影计划',
        acceptance_criteria: [],
        mode: 'react',
        credential_scope: [],
        constraints: { max_rounds: 4, max_cost_usd: 1.0, timeout_ms: 60_000, durability: 'async' },
        input_refs: [],
      }).run;
      const nowIso = '2026-12-17T01:00:00.000Z';
      withImmediateTx(db, () => {
        db.prepare(
          `INSERT INTO run_plan_steps (
             id, run_id, seq, title, summary, status, acceptance_criterion, updated_at
           ) VALUES ('plan_proj_1', ?, 1, '计划标题。', '计划说明。', 'done', '验收条件。', ?)`,
        ).run(run.id, nowIso);
        db.prepare(
          `INSERT INTO run_steps (
             id, run_id, step_index, name, capability, status, idempotency_key,
             started_at, finished_at, detail_md, plan_step_id
           ) VALUES ('step_proj_1', ?, 0, '读取文件。', 'worker.read', 'succeeded', 'idem_plan_proj_1', ?, ?, '步骤详情。', 'plan_proj_1')`,
        ).run(run.id, nowIso, nowIso);
      });

      const projection = projectRunFootprint(db, run.id);
      expect(projection?.has_plan).toBe(true);
      expect(projection?.steps[0]?.title).toBe('计划标题。');
      expect(projection?.steps[0]?.summary).toBe('计划说明。');
      expect(projection?.steps[0]?.acceptance_criterion).toBe('验收条件。');
      expect(projection?.steps[0]?.evidence[0]?.name).toBe('读取文件。');
      expect(projection?.steps[0]?.evidence[0]?.detail_md).toBe('步骤详情。');
      expect(projection?.legacy_steps[0]?.name).toBe('读取文件。');
      expect(projection?.legacy_steps[0]?.detail_md).toBe('步骤详情。');
    } finally {
      db.close();
    }
  });
});

function makePng(width: number, height: number): Buffer {
  const buf = Buffer.alloc(33);
  buf.set([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a], 0);
  buf.writeUInt32BE(13, 8);
  buf.write('IHDR', 12, 'latin1');
  buf.writeUInt32BE(width, 16);
  buf.writeUInt32BE(height, 20);
  return buf;
}

describe('Watchdog loop detection precision', () => {
  it('does not flag legitimate consecutive successful MCP/browser/edit steps as a loop', () => {
    const db = openAiloraDatabase({ dbPath: ':memory:' });
    try {
      runMigrations(db);
      const store = new RunStore(db);
      const run = store.spawnRun(
        {
          schema_version: '1.0',
          idempotency_key: 'watch-test-success-repeat',
          trace_id: 'tr-watch-success-repeat',
          thread_id: 'thread_main',
          session_key: 'ailora:web:thread_main',
          title: 'Repeated successful tool calls',
          intent: 'Run a multi-step interactive session',
          acceptance_criteria: [],
          mode: 'react',
          credential_scope: [],
          constraints: {
            max_rounds: 20,
            max_cost_usd: 1.0,
            timeout_ms: 600_000,
            durability: 'async',
          },
          input_refs: [],
        },
        '2026-12-18T10:00:00.000Z',
      ).run;
      store.transitionRun(run.id, 'running', { nowIso: '2026-12-18T10:00:01.000Z' });
      withImmediateTx(db, () => {
        for (let i = 1; i <= 4; i += 1) {
          db.prepare(
            `INSERT INTO run_steps (
               id, run_id, step_index, name, capability, idempotency_key,
               status, started_at, finished_at
             ) VALUES (?, ?, ?, 'browser click', 'browser', ?, 'succeeded', ?, ?)`,
          ).run(
            `step_ok_${i}`,
            run.id,
            i,
            `k_ok_${i}`,
            '2026-12-18T10:00:10.000Z',
            '2026-12-18T10:00:11.000Z',
          );
        }
      });
      const findings = inspectActiveRunsReadOnly(db, Date.parse('2026-12-18T10:00:30.000Z'));
      expect(findings.filter((f) => f.runId === run.id && f.reason === 'loop_detected')).toEqual(
        [],
      );
      expect(store.requireRun(run.id).status).toBe('running');
    } finally {
      db.close();
    }
  });

  it('does not flag failed edit retries with different mismatch details as a loop', () => {
    const db = openAiloraDatabase({ dbPath: ':memory:' });
    try {
      runMigrations(db);
      const store = new RunStore(db);
      const run = store.spawnRun(
        {
          schema_version: '1.0',
          idempotency_key: 'watch-test-edit-retry-details',
          trace_id: 'tr-watch-edit-retry-details',
          thread_id: 'thread_main',
          session_key: 'ailora:web:thread_main',
          title: 'Correcting patch mismatches',
          intent: 'Edit an app with corrected hunks',
          acceptance_criteria: [],
          mode: 'react',
          credential_scope: [],
          constraints: {
            max_rounds: 20,
            max_cost_usd: 1.0,
            timeout_ms: 600_000,
            durability: 'async',
          },
          input_refs: [],
        },
        '2026-12-18T10:00:00.000Z',
      ).run;
      store.transitionRun(run.id, 'running', { nowIso: '2026-12-18T10:00:01.000Z' });
      const details = [
        'hunk 14 did not match exact text',
        'hunk 14 did not match exact text',
        'hunk 14 did not match any block',
      ];
      withImmediateTx(db, () => {
        for (let i = 0; i < details.length; i += 1) {
          db.prepare(
            `INSERT INTO run_steps (
               id, run_id, step_index, name, capability, idempotency_key,
               status, error_code, detail_md, started_at, finished_at
             ) VALUES (?, ?, ?, '编辑 apps/app/index.html', 'edit', ?, 'failed', 'EDGE_PATCH_MISMATCH', ?, ?, ?)`,
          ).run(
            `step_edit_${i}`,
            run.id,
            i + 1,
            `k_edit_${i}`,
            details[i]!,
            '2026-12-18T10:00:10.000Z',
            '2026-12-18T10:00:11.000Z',
          );
        }
      });
      const findings = inspectActiveRunsReadOnly(db, Date.parse('2026-12-18T10:00:30.000Z'));
      expect(findings.filter((f) => f.runId === run.id && f.reason === 'loop_detected')).toEqual(
        [],
      );
      expect(store.requireRun(run.id).status).toBe('running');
    } finally {
      db.close();
    }
  });
});

describe('WatchObserver honest liveness & auto-resolution (ADR-0116)', () => {
  it('suppresses false liveness findings during active streaming and auto-resolves recovered or settled runs', () => {
    const db = openAiloraDatabase({ dbPath: ':memory:' });
    try {
      runMigrations(db);
      const store = new RunStore(db);
      let liveMs: number | null = Date.parse('2026-12-30T10:04:50.000Z');
      const observer = new WatchObserver(db, {
        stallThresholdMs: 120_000,
        getLastLiveActivityMs: (runId) => (runId === run.id ? liveMs : null),
      });

      const run = store.spawnRun(
        {
          schema_version: '1.0',
          idempotency_key: 'watch-liveness-live-1',
          trace_id: 'tr-watch-live-1',
          thread_id: 'thread_main',
          session_key: 'ailora:web:thread_main',
          title: 'Long Streaming Single-Step Run',
          intent: 'Build interactive app',
          acceptance_criteria: [],
          mode: 'react',
          credential_scope: [],
          constraints: {
            max_rounds: 6,
            max_cost_usd: 1.0,
            timeout_ms: 600_000,
            durability: 'async',
          },
          input_refs: [],
        },
        '2026-12-30T10:00:00.000Z',
      ).run;

      store.transitionRun(run.id, 'running', { nowIso: '2026-12-30T10:00:01.000Z' });

      // 5 minutes after last DB update, but live stream was active 10s ago -> zero liveness finding.
      const whileStreaming = observer.inspectAll(Date.parse('2026-12-30T10:05:00.000Z'));
      expect(whileStreaming.filter((f) => f.concern === 'liveness')).toHaveLength(0);
      expect(observer.listFindingsForRun(run.id)).toHaveLength(0);

      // Stream goes silent past stallThresholdMs -> genuine open liveness finding emitted.
      const whileStalled = observer.inspectAll(Date.parse('2026-12-30T10:08:00.000Z'));
      expect(whileStalled.filter((f) => f.concern === 'liveness')).toHaveLength(1);
      expect(observer.listFindingsForRun(run.id)[0]?.status).toBe('open');

      // Live streaming resumes -> next inspectAll auto-resolves the open liveness finding.
      liveMs = Date.parse('2026-12-30T10:08:25.000Z');
      const afterRecovery = observer.inspectAll(Date.parse('2026-12-30T10:08:30.000Z'));
      expect(afterRecovery.filter((f) => f.concern === 'liveness')).toHaveLength(0);
      const recoveredFindings = observer.listFindingsForRun(run.id);
      expect(recoveredFindings).toHaveLength(1);
      expect(recoveredFindings[0]?.status).toBe('resolved');
      expect(recoveredFindings[0]?.resolved_at).toBe('2026-12-30T10:08:30.000Z');

      // Another stall occurs, then the run completes -> inspectAll auto-resolves non-running runs.
      const stalledAgain = observer.inspectAll(Date.parse('2026-12-30T10:12:00.000Z'));
      expect(stalledAgain.filter((f) => f.concern === 'liveness')).toHaveLength(1);
      expect(observer.listFindingsForRun(run.id).filter((f) => f.status === 'open')).toHaveLength(
        1,
      );

      store.transitionRun(run.id, 'completed', { nowIso: '2026-12-30T10:12:10.000Z' });
      observer.inspectAll(Date.parse('2026-12-30T10:12:15.000Z'));
      const afterCompletion = observer.listFindingsForRun(run.id);
      expect(afterCompletion.every((f) => f.status === 'resolved')).toBe(true);
      expect(afterCompletion.every((f) => typeof f.resolved_at === 'string')).toBe(true);
    } finally {
      db.close();
    }
  });

  it('resolveLivenessForRun resolves only open liveness findings and leaves other concerns intact', () => {
    const db = openAiloraDatabase({ dbPath: ':memory:' });
    try {
      runMigrations(db);
      const store = new RunStore(db);
      const observer = new WatchObserver(db, { stallThresholdMs: 60_000 });
      const run = store.spawnRun(
        {
          schema_version: '1.0',
          idempotency_key: 'watch-liveness-direct-resolve',
          trace_id: 'tr-watch-resolve',
          thread_id: 'thread_main',
          session_key: 'ailora:web:thread_main',
          title: 'Direct Liveness Resolve',
          intent: 'Test direct resolve',
          acceptance_criteria: [],
          mode: 'react',
          credential_scope: [],
          constraints: {
            max_rounds: 3,
            max_cost_usd: 1.0,
            timeout_ms: 600_000,
            durability: 'async',
          },
          input_refs: [],
        },
        '2026-12-30T11:00:00.000Z',
      ).run;
      store.transitionRun(run.id, 'running', { nowIso: '2026-12-30T11:00:01.000Z' });
      withImmediateTx(db, () => {
        db.prepare(
          `INSERT INTO model_usage (
             id, run_id, plane, layer, provider, model,
             input_tokens, output_tokens, cache_read_tokens, cache_write_tokens,
             thinking_tokens, cache_status, latency_ms, cost_usd, created_at
           ) VALUES ('mu_resolve_1', ?, 'orchestrator', 'worker', 'openai', 'gpt-4o',
                     1000, 500, 0, 0, 0, 'miss', 100, 0.85, '2026-12-30T11:00:10.000Z')`,
        ).run(run.id);
      });

      observer.inspectAll(Date.parse('2026-12-30T11:03:00.000Z'));
      const changed = observer.resolveLivenessForRun(run.id, '2026-12-30T11:03:30.000Z');
      expect(changed).toBe(1);
      expect(observer.resolveLivenessForRun(run.id, '2026-12-30T11:03:35.000Z')).toBe(0);

      const findings = observer.listFindingsForRun(run.id);
      const liveness = findings.find((f) => f.concern === 'liveness');
      const cost = findings.find((f) => f.concern === 'cost');
      expect(liveness?.status).toBe('resolved');
      expect(liveness?.resolved_at).toBe('2026-12-30T11:03:30.000Z');
      expect(cost?.status).toBe('open');
    } finally {
      db.close();
    }
  });
});

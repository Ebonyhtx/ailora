import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { openAiloraDatabase, runMigrations, withImmediateTx } from '../db/index.js';
import { runCompatCutover } from '../interaction/compat-cutover-migration.js';
import {
  RunStore,
  enforceWatchdogFindings,
  inspectActiveRunsReadOnly,
} from '../orchestrator/index.js';
import { WatchObserver, projectRunFootprint, runDeterministicAcceptance } from '../watch/index.js';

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

      // inspectAcceptance rejects when circuit breaker is open, passes on clean completed run
      const blockedAcc = await observer.inspectAcceptance(run.id, 'tr-acc-1');
      expect(blockedAcc.passed).toBe(false);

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
      const okAcc = await observer.inspectAcceptance(cleanRun.id, 'tr-acc-2');
      expect(okAcc.passed).toBe(true);
    } finally {
      db.close();
    }
  });

  it('evaluates the closed web_app deterministic catalog, static fallback warning, and real browser failures', async () => {
    const goodHtml =
      '<!doctype html><html><body><button id="b" type="button">Add</button>' +
      '<script>document.getElementById("b").addEventListener("click", function () {});</script></body></html>';
    const noBrowser = await runDeterministicAcceptance({
      runId: 'run_web_static',
      targets: [{ title: 'app.html', kind: 'static_html', content: goodHtml }],
    });
    expect(noBrowser.passed).toBe(true);
    expect(noBrowser.status).toBe('passed');
    expect(noBrowser.static_floor_used).toBe(true);
    expect(noBrowser.smoke_tested_in_browser).toBe(false);
    const smoke = noBrowser.checks.find((c) => c.check_id === 'web.browser_render_smoke');
    expect(smoke?.status).toBe('unavailable');
    expect(smoke?.kind).toBe('static');
    expect(smoke?.warning_code).toBe('WARN_BROWSER_SMOKE_UNAVAILABLE');
    expect(
      noBrowser.acceptance_evidence.find((e) => e.check_id === 'web.browser_render_smoke')
        ?.warning_code,
    ).toBe('WARN_BROWSER_SMOKE_UNAVAILABLE');
    for (const id of [
      'web.file_exists_readable',
      'web.size_within_limit',
      'web.syntax_parse',
      'web.static_self_contained_csp',
    ]) {
      expect(noBrowser.checks.find((c) => c.check_id === id)?.status).toBe('passed');
    }

    const moduleHtml =
      '<!doctype html><html><body><button id="b" type="button">Go</button>' +
      '<script type="module">const value = await Promise.resolve(1); export default value;</script></body></html>';
    const moduleAcc = await runDeterministicAcceptance({
      runId: 'run_web_module',
      targets: [{ title: 'module.html', kind: 'static_html', content: moduleHtml }],
    });
    expect(moduleAcc.passed).toBe(true);
    expect(moduleAcc.checks.find((c) => c.check_id === 'web.syntax_parse')?.status).toBe('passed');

    const smokeOnly = await runDeterministicAcceptance({
      runId: 'run_web_smoke_only',
      targets: [{ title: 'app.html', kind: 'static_html', content: goodHtml }],
      checkCriteria: [{ check_id: 'web.browser_render_smoke' }],
    });
    expect(smokeOnly.passed).toBe(false);
    expect(smokeOnly.status).toBe('unavailable');
    expect(smokeOnly.static_floor_used).toBe(false);
    expect(smokeOnly.note).toContain('deterministic_checks_unavailable');

    const browserOk = await runDeterministicAcceptance({
      runId: 'run_web_browser_ok',
      targets: [{ title: 'app.html', kind: 'static_html', content: goodHtml }],
      browserPort: {
        verifyHtml: async () => ({
          verifiable: true,
          ok: true,
          errors: [],
          warnings: [],
          smoke_tested_in_browser: true,
        }),
      },
    });
    expect(browserOk.passed).toBe(true);
    expect(browserOk.static_floor_used).toBe(false);
    expect(browserOk.smoke_tested_in_browser).toBe(true);

    const browserError = await runDeterministicAcceptance({
      runId: 'run_web_browser_error',
      targets: [{ title: 'app.html', kind: 'static_html', content: goodHtml }],
      browserPort: {
        verifyHtml: async () => ({
          verifiable: true,
          ok: false,
          errors: ['ReferenceError: boom is not defined'],
          warnings: [],
          smoke_tested_in_browser: true,
        }),
      },
    });
    expect(browserError.passed).toBe(false);
    expect(browserError.status).toBe('failed');
    expect(browserError.failure_class).toBe('deliverable_defect');
    expect(browserError.checks.find((c) => c.check_id === 'web.browser_render_smoke')?.status).toBe(
      'failed',
    );

    const browserThrow = await runDeterministicAcceptance({
      runId: 'run_web_browser_throw',
      targets: [{ title: 'app.html', kind: 'static_html', content: goodHtml }],
      browserPort: {
        verifyHtml: async () => {
          throw new Error('cdp disconnected');
        },
      },
    });
    expect(browserThrow.status).toBe('failed');
    expect(browserThrow.failure_class).toBe('deliverable_defect');

    const unsafeHtml =
      '<!doctype html><html><body><script>eval("1 + 1");</script>' +
      '<script src="https://cdn.example.com/x.js"></script></body></html>';
    const staticFail = await runDeterministicAcceptance({
      runId: 'run_web_static_fail',
      targets: [{ title: 'bad.html', kind: 'static_html', content: unsafeHtml }],
    });
    expect(staticFail.passed).toBe(false);
    expect(staticFail.failure_class).toBe('deliverable_defect');
    expect(
      staticFail.checks.find((c) => c.check_id === 'web.static_self_contained_csp')?.status,
    ).toBe('failed');

    const syntaxFail = await runDeterministicAcceptance({
      runId: 'run_web_syntax_fail',
      targets: [
        {
          title: 'broken.html',
          kind: 'static_html',
          content: '<!doctype html><html><body><script>function ( {</script></body></html>',
        },
      ],
    });
    expect(syntaxFail.passed).toBe(false);
    expect(syntaxFail.checks.find((c) => c.check_id === 'web.syntax_parse')?.status).toBe('failed');

    const oversized = await runDeterministicAcceptance({
      runId: 'run_web_size',
      targets: [
        {
          title: 'huge.html',
          kind: 'static_html',
          content: `<!doctype html><html><body>${'x'.repeat(1_048_600)}</body></html>`,
        },
      ],
    });
    expect(oversized.passed).toBe(false);
    expect(oversized.checks.find((c) => c.check_id === 'web.size_within_limit')?.status).toBe(
      'failed',
    );

    const missing = await runDeterministicAcceptance({
      runId: 'run_web_missing',
      targets: [{ title: 'gone.html', kind: 'static_html', storagePath: 'library/gone.html' }],
      dataDir: '/tmp/ailora-watch-nonexistent',
    });
    expect(missing.passed).toBe(false);
    expect(missing.status).toBe('failed');
    expect(missing.failure_class).toBe('missing_artifact');
  });

  it('evaluates document and data_result deterministic checks including unavailable links', async () => {
    const goodDoc = await runDeterministicAcceptance({
      runId: 'run_doc_ok',
      targets: [
        {
          title: 'report.md',
          kind: 'markdown_document',
          content: '# 标题\n\n正文 [链接](https://example.com/report)\n',
        },
      ],
      linkChecker: async (url) => ({ ok: url.startsWith('https://'), status: 200 }),
    });
    expect(goodDoc.passed).toBe(true);
    expect(goodDoc.checks.every((c) => c.status === 'passed')).toBe(true);
    expect(goodDoc.checks.map((c) => c.check_id).sort()).toEqual(
      [
        'doc.encoding_format_parseable',
        'doc.file_exists',
        'doc.links_reachable',
        'doc.non_empty',
      ].sort(),
    );

    const emptyDoc = await runDeterministicAcceptance({
      runId: 'run_doc_empty',
      targets: [{ title: 'empty.md', kind: 'markdown_document', content: '   \n\t' }],
    });
    expect(emptyDoc.passed).toBe(false);
    expect(emptyDoc.failure_class).toBe('deliverable_defect');
    expect(emptyDoc.checks.find((c) => c.check_id === 'doc.non_empty')?.status).toBe('failed');

    const binaryDoc = await runDeterministicAcceptance({
      runId: 'run_doc_binary',
      targets: [{ title: 'bad.md', kind: 'markdown_document', content: 'abc\u0000def' }],
    });
    expect(binaryDoc.passed).toBe(false);
    expect(
      binaryDoc.checks.find((c) => c.check_id === 'doc.encoding_format_parseable')?.status,
    ).toBe('failed');

    const brokenLink = await runDeterministicAcceptance({
      runId: 'run_doc_link_fail',
      targets: [
        {
          title: 'links.md',
          kind: 'markdown_document',
          content: 'see [broken](https://example.com/missing)',
        },
      ],
      linkChecker: async () => ({ ok: false, status: 404 }),
    });
    expect(brokenLink.passed).toBe(false);
    expect(brokenLink.failure_class).toBe('deliverable_defect');
    expect(brokenLink.checks.find((c) => c.check_id === 'doc.links_reachable')?.status).toBe(
      'failed',
    );

    const unavailableLink = await runDeterministicAcceptance({
      runId: 'run_doc_link_unavailable',
      targets: [
        {
          title: 'links.md',
          kind: 'markdown_document',
          content: 'see [slow](https://example.com/timeout)',
        },
      ],
      linkChecker: async () => ({ ok: false, unavailable: true, error: 'timeout' }),
    });
    expect(unavailableLink.passed).toBe(false);
    expect(unavailableLink.status).toBe('unavailable');
    expect(unavailableLink.failure_class).toBe('verifier_unavailable');
    expect(unavailableLink.checks.find((c) => c.check_id === 'doc.links_reachable')?.status).toBe(
      'unavailable',
    );

    const goodData = await runDeterministicAcceptance({
      runId: 'run_data_ok',
      targets: [
        {
          title: 'rows.json',
          kind: 'json_data',
          content: JSON.stringify([
            { name: 'Ada', age: 36 },
            { name: 'Lin', age: 29 },
          ]),
        },
      ],
      checkCriteria: [
        { check_id: 'data.parse_ok' },
        {
          check_id: 'data.schema_valid',
          params: {
            schema: {
              type: 'object',
              required: ['name', 'age'],
              properties: { name: { type: 'string' }, age: { type: 'integer' } },
            },
          },
        },
        {
          check_id: 'data.required_fields_types',
          params: {
            required_fields: ['name', 'age'],
            fields: { name: 'string', age: 'integer' },
          },
        },
        {
          check_id: 'data.value_ranges_constraints',
          params: { value_ranges: { age: { min: 18, max: 120 } } },
        },
      ],
    });
    expect(goodData.passed).toBe(true);
    expect(goodData.checks.every((c) => c.status === 'passed')).toBe(true);

    const badSchema = await runDeterministicAcceptance({
      runId: 'run_data_schema_fail',
      targets: [
        {
          title: 'rows.json',
          kind: 'json_data',
          content: JSON.stringify([{ name: 'Ada', age: 'old' }]),
        },
      ],
      checkCriteria: [
        { check_id: 'data.parse_ok' },
        {
          check_id: 'data.schema_valid',
          params: {
            schema: {
              type: 'object',
              required: ['name', 'age'],
              properties: { name: { type: 'string' }, age: { type: 'integer' } },
            },
          },
        },
        {
          check_id: 'data.required_fields_types',
          params: { required_fields: ['name', 'age'], fields: { name: 'string', age: 'integer' } },
        },
      ],
    });
    expect(badSchema.passed).toBe(false);
    expect(badSchema.failure_class).toBe('deliverable_defect');
    expect(badSchema.checks.find((c) => c.check_id === 'data.schema_valid')?.status).toBe('failed');
    expect(badSchema.checks.find((c) => c.check_id === 'data.required_fields_types')?.status).toBe(
      'failed',
    );

    const badRange = await runDeterministicAcceptance({
      runId: 'run_data_range_fail',
      targets: [
        {
          title: 'rows.json',
          kind: 'json_data',
          content: JSON.stringify([{ name: 'Ada', age: 200 }]),
        },
      ],
      checkCriteria: [
        { check_id: 'data.parse_ok' },
        {
          check_id: 'data.value_ranges_constraints',
          params: { value_ranges: { age: { min: 0, max: 120 } } },
        },
      ],
    });
    expect(badRange.passed).toBe(false);
    expect(
      badRange.checks.find((c) => c.check_id === 'data.value_ranges_constraints')?.status,
    ).toBe('failed');

    const badJson = await runDeterministicAcceptance({
      runId: 'run_data_parse_fail',
      targets: [{ title: 'broken.json', kind: 'json_data', content: '{not json' }],
    });
    expect(badJson.passed).toBe(false);
    expect(badJson.checks.find((c) => c.check_id === 'data.parse_ok')?.status).toBe('failed');

    const csv = await runDeterministicAcceptance({
      runId: 'run_csv_ok',
      targets: [
        {
          title: 'table.csv',
          kind: 'csv_data',
          content: 'name,age\nAda,36\nLin,29\n',
        },
      ],
    });
    expect(csv.passed).toBe(true);
  });

  it('keeps the deterministic gate read-only, report-only, LLM-free, and fail-closed on check_only gaps', async () => {
    const db = openAiloraDatabase({ dbPath: ':memory:' });
    try {
      runMigrations(db);
      const store = new RunStore(db);
      const run = store.spawnRun({
        schema_version: '1.0',
        idempotency_key: 'watch-det-gate',
        trace_id: 'tr-det-gate',
        thread_id: 'thread_main',
        session_key: 'ailora:web:thread_main',
        title: '确定性检查',
        intent: '写一份简单文档',
        acceptance_criteria: [],
        mode: 'react',
        credential_scope: [],
        constraints: { max_rounds: 3, max_cost_usd: 1.0, timeout_ms: 60_000, durability: 'async' },
        input_refs: [],
        verification_brief: {
          deliverable_count: 1,
          artifact_kind: 'markdown_document',
          check_criteria: [{ check_id: 'doc.non_empty' }],
        },
      }).run;
      expect(run.verification_route).toBe('check_only');
      store.transitionRun(run.id, 'running');
      store.transitionRun(run.id, 'completed');
      const beforeRun = store.requireRun(run.id);
      const beforeMessages = (
        db.prepare('SELECT COUNT(*) AS cnt FROM messages').get() as { cnt: number }
      ).cnt;
      const observer = new WatchObserver(db);
      const result = await observer.inspectAcceptance(run.id, 'tr-det-gate', {
        artifacts: [{ title: 'note.md', kind: 'markdown_document', content: '正文内容' }],
        checkCriteria: [{ check_id: 'doc.non_empty' }],
      });
      expect(result.passed).toBe(true);
      expect(result.status).toBe('passed');
      expect(result.checks.map((c) => c.check_id)).toEqual(['doc.non_empty']);
      const afterRun = store.requireRun(run.id);
      expect(afterRun.status).toBe(beforeRun.status);
      expect(afterRun.updated_at).toBe(beforeRun.updated_at);
      expect(afterRun.summary_md).toBe(beforeRun.summary_md);
      expect(
        (db.prepare('SELECT COUNT(*) AS cnt FROM messages').get() as { cnt: number }).cnt,
      ).toBe(beforeMessages);

      // check_only without structured criteria fails closed instead of inventing checks.
      withImmediateTx(db, () => {
        db.prepare("UPDATE runs SET verification_brief_json = '{}' WHERE id = ?").run(run.id);
      });
      const missingCriteria = await observer.inspectAcceptance(run.id, 'tr-det-gate', {
        artifacts: [{ title: 'note.md', kind: 'markdown_document', content: '正文内容' }],
      });
      expect(missingCriteria.passed).toBe(false);
      expect(missingCriteria.status).toBe('failed');
      expect(missingCriteria.note).toBe('missing_check_criteria');
      expect(missingCriteria.failure_class).toBe('deliverable_defect');

      // Persisted hard workspace checks are factual sandbox evidence and block before any verifier.
      const sandboxRun = store.spawnRun({
        schema_version: '1.0',
        idempotency_key: 'watch-sandbox-gate',
        trace_id: 'tr-sandbox',
        thread_id: 'thread_main',
        session_key: 'ailora:web:thread_main',
        title: '代码修改',
        intent: '修改代码',
        acceptance_criteria: ['tests pass'],
        mode: 'react',
        credential_scope: [],
        constraints: { max_rounds: 3, max_cost_usd: 1.0, timeout_ms: 60_000, durability: 'async' },
        input_refs: [],
      }).run;
      store.transitionRun(sandboxRun.id, 'running');
      store.transitionRun(sandboxRun.id, 'completed');
      withImmediateTx(db, () => {
        db.prepare(
          `INSERT INTO run_context (run_id, key, value_json, updated_at)
           VALUES (?, 'acceptance_result', ?, ?)`,
        ).run(
          sandboxRun.id,
          JSON.stringify({
            mode: 'hard',
            passed: false,
            checks_run: 1,
            checks: [{ name: 'test', ok: false }],
            note: '检查未通过：test（AssertionError）',
          }),
          new Date().toISOString(),
        );
      });
      const sandboxResult = await observer.inspectAcceptance(sandboxRun.id, 'tr-sandbox');
      expect(sandboxResult.passed).toBe(false);
      expect(sandboxResult.status).toBe('failed');
      expect(sandboxResult.failure_class).toBe('deliverable_defect');
      expect(sandboxResult.checks.some((c) => c.kind === 'sandbox' && c.status === 'failed')).toBe(
        true,
      );
      expect(sandboxResult.acceptance_evidence.some((e) => e.kind === 'sandbox')).toBe(true);

      // Advisory workspace checks (no acceptance criteria) never block delivery.
      const advisoryRun = store.spawnRun({
        schema_version: '1.0',
        idempotency_key: 'watch-sandbox-advisory',
        trace_id: 'tr-advisory',
        thread_id: 'thread_main',
        session_key: 'ailora:web:thread_main',
        title: '代码修改二',
        intent: '修改代码',
        acceptance_criteria: [],
        mode: 'react',
        credential_scope: [],
        constraints: { max_rounds: 3, max_cost_usd: 1.0, timeout_ms: 60_000, durability: 'async' },
        input_refs: [],
      }).run;
      store.transitionRun(advisoryRun.id, 'running');
      store.transitionRun(advisoryRun.id, 'completed');
      withImmediateTx(db, () => {
        db.prepare(
          `INSERT INTO run_context (run_id, key, value_json, updated_at)
           VALUES (?, 'acceptance_result', ?, ?)`,
        ).run(
          advisoryRun.id,
          JSON.stringify({
            mode: 'advisory',
            passed: false,
            checks_run: 1,
            checks: [{ name: 'test', ok: false }],
          }),
          new Date().toISOString(),
        );
      });
      const advisoryResult = await observer.inspectAcceptance(advisoryRun.id, 'tr-advisory');
      expect(advisoryResult.passed).toBe(true);
    } finally {
      db.close();
    }
  });

  it('fails invalid UTF-8 documents and never silently passes an unavailable default link checker', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'ailora-watch-utf8-'));
    try {
      writeFileSync(join(dir, 'broken.md'), Buffer.from([0xff, 0xfe, 0x80, 0x0a]));
      const invalidUtf8 = await runDeterministicAcceptance({
        runId: 'run_doc_invalid_utf8',
        dataDir: dir,
        targets: [{ title: 'broken.md', kind: 'markdown_document', storagePath: 'broken.md' }],
      });
      expect(invalidUtf8.passed).toBe(false);
      expect(invalidUtf8.failure_class).toBe('deliverable_defect');
      expect(
        invalidUtf8.checks.find((c) => c.check_id === 'doc.encoding_format_parseable')?.status,
      ).toBe('failed');

      const defaultLinkCheck = await runDeterministicAcceptance({
        runId: 'run_doc_default_link',
        targets: [
          {
            title: 'links.md',
            kind: 'markdown_document',
            content: 'see [site](https://example.com/page)',
          },
        ],
      });
      expect(defaultLinkCheck.passed).toBe(false);
      expect(defaultLinkCheck.status).toBe('unavailable');
      expect(defaultLinkCheck.failure_class).toBe('verifier_unavailable');
      expect(
        defaultLinkCheck.checks.find((c) => c.check_id === 'doc.links_reachable')?.status,
      ).toBe('unavailable');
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

  it('canonicalizes legacy plan and step markup through the cutover before the read-only footprint projection', () => {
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
        title: '旧计划投影',
        intent: '投影旧计划',
        acceptance_criteria: [],
        mode: 'react',
        credential_scope: [],
        constraints: { max_rounds: 4, max_cost_usd: 1.0, timeout_ms: 60_000, durability: 'async' },
        input_refs: [],
      }).run;
      const nowIso = '2026-12-17T01:00:00.000Z';
      const legacyTitle = '计划标题。</summary>\n<｜｜DSML｜｜ parameter name="x">["a"]';
      const legacySummary = '计划说明。</summary>\n<｜｜DSML｜｜ parameter name="x">["a"]';
      const legacyCriterion = '验收条件。</summary>\n<｜｜DSML｜｜ parameter name="x">["a"]';
      const legacyName = '读取文件。</summary>\n<｜｜DSML｜｜ parameter name="x">["a"]';
      const legacyDetail = '步骤详情。</summary>\n<｜｜DSML｜｜ parameter name="x">["a"]';
      withImmediateTx(db, () => {
        db.prepare(
          `INSERT INTO run_plan_steps (
             id, run_id, seq, title, summary, status, acceptance_criterion, updated_at
           ) VALUES ('plan_proj_1', ?, 1, ?, ?, 'done', ?, ?)`,
        ).run(run.id, legacyTitle, legacySummary, legacyCriterion, nowIso);
        db.prepare(
          `INSERT INTO run_steps (
             id, run_id, step_index, name, capability, status, idempotency_key,
             started_at, finished_at, detail_md, plan_step_id
           ) VALUES ('step_proj_1', ?, 0, ?, 'worker.read', 'succeeded', 'idem_plan_proj_1', ?, ?, ?, 'plan_proj_1')`,
        ).run(run.id, legacyName, nowIso, nowIso, legacyDetail);
      });

      runCompatCutover(db);
      const projection = projectRunFootprint(db, run.id);
      expect(projection?.has_plan).toBe(true);
      expect(projection?.steps[0]?.title).toBe('计划标题。');
      expect(projection?.steps[0]?.summary).toBe('计划说明。');
      expect(projection?.steps[0]?.acceptance_criterion).toBe('验收条件。');
      expect(projection?.steps[0]?.evidence[0]?.name).toBe('读取文件。');
      expect(projection?.steps[0]?.evidence[0]?.detail_md).toBe('步骤详情。');
      expect(projection?.legacy_steps[0]?.name).toBe('读取文件。');
      expect(projection?.legacy_steps[0]?.detail_md).toBe('步骤详情。');

      const rawPlan = db
        .prepare(
          "SELECT title, summary, acceptance_criterion FROM run_plan_steps WHERE id = 'plan_proj_1'",
        )
        .get() as { title: string; summary: string; acceptance_criterion: string };
      expect(rawPlan).toEqual({
        title: '计划标题。',
        summary: '计划说明。',
        acceptance_criterion: '验收条件。',
      });
      const rawStep = db
        .prepare("SELECT name, detail_md FROM run_steps WHERE id = 'step_proj_1'")
        .get() as { name: string; detail_md: string };
      expect(rawStep).toEqual({ name: '读取文件。', detail_md: '步骤详情。' });
    } finally {
      db.close();
    }
  });

  it('fails closed on missing or malformed structured data check params', async () => {
    const target = {
      title: 'rows.json',
      kind: 'json_data' as const,
      content: JSON.stringify([{ name: 'Ada', age: 36 }]),
    };
    const missingSchema = await runDeterministicAcceptance({
      runId: 'run_data_missing_schema',
      targets: [target],
      checkCriteria: [{ check_id: 'data.schema_valid' }],
    });
    expect(missingSchema.passed).toBe(false);
    expect(missingSchema.status).toBe('failed');
    expect(missingSchema.checks.some((c) => c.summary_ref === 'invalid_check_criteria')).toBe(true);

    const cases = [
      [{ check_id: 'data.schema_valid', params: { schema: {} } }],
      [{ check_id: 'data.required_fields_types' }],
      [{ check_id: 'data.required_fields_types', params: { fields: { name: 'unknown_type' } } }],
      [{ check_id: 'data.value_ranges_constraints' }],
      [
        {
          check_id: 'data.value_ranges_constraints',
          params: { value_ranges: { age: { min: 'low' } } },
        },
      ],
    ];
    for (const [index, criteria] of cases.entries()) {
      const result = await runDeterministicAcceptance({
        runId: `run_data_bad_params_${index}`,
        targets: [target],
        checkCriteria: criteria,
      });
      expect(result.passed).toBe(false);
      expect(result.status).toBe('failed');
      expect(result.checks.some((c) => c.summary_ref === 'invalid_check_criteria')).toBe(true);
    }

    const defaultJson = await runDeterministicAcceptance({
      runId: 'run_data_default_criteria',
      targets: [target],
    });
    expect(defaultJson.passed).toBe(true);
    expect(defaultJson.checks.map((c) => c.check_id)).toEqual(['data.parse_ok']);
  });

  it('fails malformed check_only criteria closed and evaluates every document link up to the cap', async () => {
    const db = openAiloraDatabase({ dbPath: ':memory:' });
    try {
      runMigrations(db);
      const store = new RunStore(db);
      const invalidCriteria = await runDeterministicAcceptance({
        runId: 'run_invalid_criteria',
        targets: [{ title: 'report.md', kind: 'markdown_document', content: '# 报告\n\n正文\n' }],
        checkCriteria: [{ check_id: 'doc.made_up' }],
      });
      expect(invalidCriteria.passed).toBe(false);
      expect(invalidCriteria.status).toBe('failed');
      expect(invalidCriteria.note).toContain('deterministic_checks_failed');
      expect(invalidCriteria.checks.some((c) => c.summary_ref === 'invalid_check_criteria')).toBe(
        true,
      );

      const checkOnly = store.spawnRun({
        schema_version: '1.0',
        idempotency_key: 'watch-malformed-check-only',
        trace_id: 'tr_malformed',
        thread_id: 'thread_main',
        session_key: 'ailora:web:thread_main',
        title: '畸形 criteria',
        intent: '写文档',
        acceptance_criteria: [],
        mode: 'react',
        credential_scope: [],
        constraints: { max_rounds: 3, max_cost_usd: 1.0, timeout_ms: 60_000, durability: 'async' },
        input_refs: [],
        verification_brief: {
          deliverable_count: 1,
          artifact_kind: 'markdown_document',
          check_criteria: [{ check_id: 'doc.non_empty' }],
        },
      }).run;
      expect(checkOnly.verification_route).toBe('check_only');
      store.transitionRun(checkOnly.id, 'running');
      store.transitionRun(checkOnly.id, 'completed');
      const observer = new WatchObserver(db);
      const inspection = await observer.inspectAcceptance(checkOnly.id, 'tr_malformed', {
        checkCriteria: [{ check_id: 'doc.made_up' }],
      });
      expect(inspection.passed).toBe(false);
      expect(inspection.status).toBe('failed');
      expect(inspection.note).toBe('invalid_check_criteria');

      const links = Array.from(
        { length: 21 },
        (_, index) => `[link${index}](https://example.com/link${index})`,
      ).join(' ');
      let checkedLinks = 0;
      const manyLinks = await runDeterministicAcceptance({
        runId: 'run_many_links',
        targets: [
          { title: 'links.md', kind: 'markdown_document', content: `# Links\n\n${links}\n` },
        ],
        linkChecker: async (url) => {
          checkedLinks += 1;
          return { ok: !url.endsWith('/link20'), status: url.endsWith('/link20') ? 404 : 200 };
        },
      });
      expect(checkedLinks).toBe(21);
      expect(manyLinks.passed).toBe(false);
      expect(manyLinks.checks.find((c) => c.check_id === 'doc.links_reachable')?.status).toBe(
        'failed',
      );
    } finally {
      db.close();
    }
  });

  it('re-derives legacy non-check_only route criteria from the brief and rejects mismatched artifact families', async () => {
    const db = openAiloraDatabase({ dbPath: ':memory:' });
    try {
      runMigrations(db);
      const store = new RunStore(db);
      const criteria = [
        { check_id: 'data.parse_ok' },
        {
          check_id: 'data.schema_valid',
          params: { schema: { type: 'object', required: ['value'] } },
        },
      ];
      const run = store.spawnRun({
        schema_version: '1.0',
        idempotency_key: 'watch-legacy-route-criteria',
        trace_id: 'tr_legacy_route',
        thread_id: 'thread_main',
        session_key: 'ailora:web:thread_main',
        title: '旧路由数据文件',
        intent: '生成数据 JSON',
        acceptance_criteria: [],
        mode: 'react',
        credential_scope: [],
        constraints: { max_rounds: 3, max_cost_usd: 1.0, timeout_ms: 60_000, durability: 'async' },
        input_refs: [],
        verification_brief: {
          deliverable_count: 1,
          artifact_kind: 'json_data',
          artifact_kinds: ['json_data'],
          check_criteria: criteria,
          flags: { dynamic_content: true },
        },
      }).run;
      expect(run.verification_route).toBe('check_plus_verifier');
      store.transitionRun(run.id, 'running');
      store.transitionRun(run.id, 'completed');
      // Simulate a legacy row whose server-derived criterion ids were not persisted yet.
      withImmediateTx(db, () => {
        db.prepare("UPDATE runs SET route_criterion_check_ids_json = '[]' WHERE id = ?").run(
          run.id,
        );
      });
      const observer = new WatchObserver(db);
      const inspection = await observer.inspectAcceptance(run.id, 'tr_legacy_route', {
        artifacts: [{ title: 'data.json', kind: 'json_data', content: '{"value":1}\n' }],
      });
      expect(inspection.passed).toBe(true);
      expect(inspection.checks.map((check) => check.check_id)).toEqual([
        'data.parse_ok',
        'data.schema_valid',
      ]);
      expect(
        inspection.checks.find((check) => check.check_id === 'data.schema_valid')?.status,
      ).toBe('passed');

      // Even when persisted route ids mention a check from another family, the expected target
      // kind filters it out and falls back to the target family defaults.
      const mismatched = await observer.inspectAcceptance(run.id, 'tr_kind_mismatch', {
        expectedArtifactKind: 'markdown_document',
        artifacts: [{ title: 'report.md', kind: 'markdown_document', content: '# 报告\n\n正文\n' }],
      });
      expect(mismatched.passed).toBe(true);
      expect(mismatched.checks.some((check) => check.check_id === 'data.parse_ok')).toBe(false);
      expect(mismatched.checks.some((check) => check.check_id === 'data.schema_valid')).toBe(false);
      expect(mismatched.checks.every((check) => check.check_id.startsWith('doc.'))).toBe(true);
      expect(mismatched.checks.find((check) => check.check_id === 'doc.file_exists')?.status).toBe(
        'passed',
      );
    } finally {
      db.close();
    }
  });

  it('routes an unmapped brief criterion fail-closed without treating it as a repairable artifact defect', async () => {
    const db = openAiloraDatabase({ dbPath: ':memory:' });
    try {
      runMigrations(db);
      const store = new RunStore(db);
      const run = store.spawnRun({
        schema_version: '1.0',
        idempotency_key: 'watch-unmapped-brief-criterion',
        trace_id: 'tr_unmapped',
        thread_id: 'thread_main',
        session_key: 'ailora:web:thread_main',
        title: '未映射 criteria 应用',
        intent: '做一个静态应用',
        acceptance_criteria: [],
        mode: 'react',
        credential_scope: [],
        constraints: { max_rounds: 3, max_cost_usd: 1.0, timeout_ms: 60_000, durability: 'async' },
        input_refs: [],
        verification_brief: {
          deliverable_count: 1,
          artifact_kind: 'static_html',
          artifact_kinds: ['static_html'],
          check_criteria: [{ check_id: 'static_html_self_contained' }],
          flags: { interactive_semantics: true },
        },
      }).run;
      expect(run.verification_route).toBe('check_plus_verifier');
      expect(run.route_rule_id).toBe('R-COMPLEX-FC-01');
      expect(JSON.parse(run.route_criterion_check_ids_json ?? '[]')).toEqual([]);
      store.transitionRun(run.id, 'running');
      store.transitionRun(run.id, 'completed');

      const goodHtml =
        '<!doctype html><html><body><button id="b" type="button">Add</button>' +
        '<script>document.getElementById("b").addEventListener("click", function () {});</script></body></html>';
      const observer = new WatchObserver(db);
      const inspection = await observer.inspectAcceptance(run.id, 'tr_unmapped', {
        artifacts: [{ title: 'app.html', kind: 'static_html', content: goodHtml }],
      });
      expect(inspection.passed).toBe(true);
      expect(inspection.status).toBe('passed');
      expect(inspection.checks.some((c) => c.summary_ref === 'invalid_check_criteria')).toBe(false);
      expect(inspection.checks.map((c) => c.check_id)).toEqual([
        'web.file_exists_readable',
        'web.size_within_limit',
        'web.syntax_parse',
        'web.static_self_contained_csp',
        'web.browser_render_smoke',
      ]);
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
  buf[24] = 8;
  buf[25] = 6;
  return buf;
}

function makeJpeg(width: number, height: number): Buffer {
  const buf = Buffer.alloc(24);
  buf[0] = 0xff;
  buf[1] = 0xd8;
  buf[2] = 0xff;
  buf[3] = 0xc0;
  buf.writeUInt16BE(17, 4);
  buf[6] = 8;
  buf.writeUInt16BE(height, 7);
  buf.writeUInt16BE(width, 9);
  return buf;
}

function makeWebp(width: number, height: number): Buffer {
  const buf = Buffer.alloc(30);
  buf.write('RIFF', 0, 'latin1');
  buf.writeUInt32LE(22, 4);
  buf.write('WEBP', 8, 'latin1');
  buf.write('VP8X', 12, 'latin1');
  buf.writeUInt32LE(10, 16);
  buf.writeUIntLE(width - 1, 24, 3);
  buf.writeUIntLE(height - 1, 27, 3);
  return buf;
}

function makeGif(width: number, height: number): Buffer {
  const buf = Buffer.alloc(10);
  buf.write('GIF89a', 0, 'latin1');
  buf.writeUInt16LE(width, 6);
  buf.writeUInt16LE(height, 8);
  return buf;
}

function makePdf(
  options: { readonly objectBody?: string; readonly extraBytes?: Buffer } = {},
): Buffer {
  const prefix = Buffer.from('%PDF-1.4\n', 'latin1');
  const object = Buffer.from(
    `1 0 obj\n${options.objectBody ?? '<< /Type /Catalog >>'}\nendobj\n`,
    'latin1',
  );
  const extra = options.extraBytes ?? Buffer.alloc(0);
  const xrefOffset = prefix.length + extra.length + object.length;
  const rest = Buffer.from(
    `xref\n0 2\n0000000000 65535 f \n${String(prefix.length).padStart(
      10,
      '0',
    )} 00000 n \nstartxref\n${xrefOffset}\n%%EOF\n`,
    'latin1',
  );
  return Buffer.concat([prefix, extra, object, rest]);
}

function makeWav(durationMs = 1000): Buffer {
  const byteRate = 16000;
  const dataSize = Math.max(1, Math.round((byteRate * durationMs) / 1000));
  const buf = Buffer.alloc(44 + dataSize);
  buf.write('RIFF', 0, 'latin1');
  buf.writeUInt32LE(36 + dataSize, 4);
  buf.write('WAVE', 8, 'latin1');
  buf.write('fmt ', 12, 'latin1');
  buf.writeUInt32LE(16, 16);
  buf.writeUInt16LE(1, 20);
  buf.writeUInt16LE(1, 22);
  buf.writeUInt32LE(8000, 24);
  buf.writeUInt32LE(byteRate, 28);
  buf.writeUInt16LE(2, 32);
  buf.writeUInt16LE(16, 34);
  buf.write('data', 36, 'latin1');
  buf.writeUInt32LE(dataSize, 40);
  return buf;
}

function mp4Box(type: string, payload: Buffer): Buffer {
  const out = Buffer.alloc(8 + payload.length);
  out.writeUInt32BE(out.length, 0);
  out.write(type, 4, 'latin1');
  payload.copy(out, 8);
  return out;
}

function makeMp4(durationMs = 2500): Buffer {
  const ftyp = mp4Box(
    'ftyp',
    Buffer.concat([Buffer.from('isom', 'latin1'), Buffer.alloc(4), Buffer.from('isom', 'latin1')]),
  );
  const mvhdPayload = Buffer.alloc(100);
  mvhdPayload[0] = 0;
  mvhdPayload.writeUInt32BE(1000, 12);
  mvhdPayload.writeUInt32BE(Math.round((durationMs / 1000) * 1000), 16);
  const moov = mp4Box('moov', mp4Box('mvhd', mvhdPayload));
  return Buffer.concat([ftyp, moov]);
}

function ebmlSize(n: number): Buffer {
  if (n < 0x7f) return Buffer.from([0x80 | n]);
  if (n < 0x3fff) return Buffer.from([0x40 | (n >> 8), n & 0xff]);
  return Buffer.from([0x20 | (n >> 16), (n >> 8) & 0xff, n & 0xff]);
}

function ebmlElement(id: readonly number[], payload: Buffer): Buffer {
  return Buffer.concat([Buffer.from(id), ebmlSize(payload.length), payload]);
}

function makeWebm(durationMs = 2500): Buffer {
  const header = ebmlElement([0x1a, 0x45, 0xdf, 0xa3], Buffer.alloc(4));
  const timecodeScale = ebmlElement([0x2a, 0xd7, 0xb1], Buffer.from([0x0f, 0x42, 0x40]));
  const durationPayload = Buffer.alloc(8);
  durationPayload.writeDoubleBE(durationMs, 0);
  const duration = ebmlElement([0x44, 0x89], durationPayload);
  const info = ebmlElement([0x15, 0x49, 0xa9, 0x66], Buffer.concat([timecodeScale, duration]));
  const segment = ebmlElement([0x18, 0x53, 0x80, 0x67], info);
  return Buffer.concat([header, segment]);
}

describe('apps/server ADR-0042/0051 binary deterministic check families', () => {
  it('checks image signature/dimensions over raw buffers with bounds, size, and missing-file failures', async () => {
    const png = makePng(64, 32);
    const ok = await runDeterministicAcceptance({
      runId: 'run_img_ok',
      targets: [{ title: 'poster.png', kind: 'image_png', contentBase64: png.toString('base64') }],
    });
    expect(ok.passed).toBe(true);
    expect(ok.checks.map((c) => c.check_id).sort()).toEqual(
      [
        'image.file_exists_readable',
        'image.size_within_limit',
        'image.signature_valid',
        'image.dimensions_parseable',
      ].sort(),
    );
    expect(ok.checks.find((c) => c.check_id === 'image.dimensions_parseable')?.summary_ref).toBe(
      'dimensions:64x32',
    );
    expect(ok.checks.find((c) => c.check_id === 'image.signature_valid')?.summary_ref).toBe(
      'signature:png',
    );

    const jpeg = makeJpeg(80, 60);
    const jpegOk = await runDeterministicAcceptance({
      runId: 'run_img_jpeg',
      targets: [{ title: 'photo.jpg', kind: 'image_jpeg', contentBase64: jpeg.toString('base64') }],
      checkCriteria: [{ check_id: 'image.dimensions_parseable' }],
    });
    expect(jpegOk.passed).toBe(true);
    expect(jpegOk.checks[0]?.summary_ref).toBe('dimensions:80x60');

    const webp = makeWebp(120, 90);
    const webpOk = await runDeterministicAcceptance({
      runId: 'run_img_webp',
      targets: [
        { title: 'cover.webp', kind: 'image_webp', contentBase64: webp.toString('base64') },
      ],
      checkCriteria: [{ check_id: 'image.dimensions_parseable' }],
    });
    expect(webpOk.passed).toBe(true);
    expect(webpOk.checks[0]?.summary_ref).toBe('dimensions:120x90');

    const gif = makeGif(16, 32);
    const gifOk = await runDeterministicAcceptance({
      runId: 'run_img_gif',
      targets: [{ title: 'anim.gif', kind: 'image_gif', contentBase64: gif.toString('base64') }],
      checkCriteria: [
        { check_id: 'image.signature_valid' },
        { check_id: 'image.dimensions_parseable', params: { min_width: 16, max_height: 32 } },
      ],
    });
    expect(gifOk.passed).toBe(true);
    expect(gifOk.checks[1]?.summary_ref).toBe('dimensions:16x32');

    // A PNG file declared as JPEG must fail signature validation (raw bytes, never UTF-8).
    const mismatch = await runDeterministicAcceptance({
      runId: 'run_img_mismatch',
      targets: [{ title: 'wrong.jpg', kind: 'image_jpeg', contentBase64: png.toString('base64') }],
      checkCriteria: [{ check_id: 'image.signature_valid' }],
    });
    expect(mismatch.passed).toBe(false);
    expect(mismatch.failure_class).toBe('deliverable_defect');
    expect(mismatch.checks[0]?.summary_ref).toContain('signature_mismatch');

    const tooBig = await runDeterministicAcceptance({
      runId: 'run_img_big',
      targets: [{ title: 'poster.png', kind: 'image_png', contentBase64: png.toString('base64') }],
      checkCriteria: [{ check_id: 'image.size_within_limit', params: { max_bytes: 10 } }],
    });
    expect(tooBig.passed).toBe(false);
    expect(tooBig.checks[0]?.summary_ref).toContain('size_exceeded');

    const bounds = await runDeterministicAcceptance({
      runId: 'run_img_bounds',
      targets: [{ title: 'poster.png', kind: 'image_png', contentBase64: png.toString('base64') }],
      checkCriteria: [
        { check_id: 'image.dimensions_parseable', params: { min_width: 100, max_width: 500 } },
      ],
    });
    expect(bounds.passed).toBe(false);
    expect(bounds.checks[0]?.summary_ref).toContain('dimensions_out_of_bounds');

    const corrupt = await runDeterministicAcceptance({
      runId: 'run_img_corrupt',
      targets: [
        {
          title: 'bad.png',
          kind: 'image_png',
          contentBase64: Buffer.from('not-a-png').toString('base64'),
        },
      ],
      checkCriteria: [
        { check_id: 'image.signature_valid' },
        { check_id: 'image.dimensions_parseable' },
      ],
    });
    expect(corrupt.passed).toBe(false);
    expect(corrupt.checks.every((c) => c.status === 'failed')).toBe(true);

    const missing = await runDeterministicAcceptance({
      runId: 'run_img_missing',
      targets: [{ title: 'gone.png', kind: 'image_png', storagePath: 'library/gone.png' }],
      dataDir: '/tmp/ailora-watch-nonexistent',
    });
    expect(missing.passed).toBe(false);
    expect(missing.failure_class).toBe('missing_artifact');
    expect(missing.checks[0]?.check_id).toBe('image.file_exists_readable');
  });

  it('checks PDF header/structure fail-closed over raw bytes and never auto-passes encrypted/object-stream files', async () => {
    const pdf = makePdf();
    const ok = await runDeterministicAcceptance({
      runId: 'run_pdf_ok',
      targets: [
        { title: 'report.pdf', kind: 'pdf_document', contentBase64: pdf.toString('base64') },
      ],
    });
    expect(ok.passed).toBe(true);
    expect(ok.checks.map((c) => c.check_id).sort()).toEqual(
      [
        'pdf.file_exists_readable',
        'pdf.size_within_limit',
        'pdf.header_valid',
        'pdf.basic_structure',
      ].sort(),
    );
    expect(ok.checks.find((c) => c.check_id === 'pdf.basic_structure')?.summary_ref).toContain(
      'pdf_structure_ok',
    );

    const binaryPdf = makePdf({ extraBytes: Buffer.from([0x80, 0xff, 0x00, 0xfe]) });
    const binaryOk = await runDeterministicAcceptance({
      runId: 'run_pdf_binary',
      targets: [
        { title: 'binary.pdf', kind: 'pdf_document', contentBase64: binaryPdf.toString('base64') },
      ],
      checkCriteria: [{ check_id: 'pdf.basic_structure' }],
    });
    expect(binaryOk.passed).toBe(true);

    const badHeader = Buffer.from(
      makePdf().toString('latin1').replace('%PDF-1.4', 'NOTPDF-1'),
      'latin1',
    );
    const headerFail = await runDeterministicAcceptance({
      runId: 'run_pdf_header',
      targets: [
        { title: 'bad.pdf', kind: 'pdf_document', contentBase64: badHeader.toString('base64') },
      ],
      checkCriteria: [{ check_id: 'pdf.header_valid' }],
    });
    expect(headerFail.passed).toBe(false);
    expect(headerFail.checks[0]?.summary_ref).toContain('pdf_header_invalid');

    const noEof = Buffer.from(makePdf().toString('latin1').replace('%%EOF', ''), 'latin1');
    const eofFail = await runDeterministicAcceptance({
      runId: 'run_pdf_eof',
      targets: [
        { title: 'bad.pdf', kind: 'pdf_document', contentBase64: noEof.toString('base64') },
      ],
      checkCriteria: [{ check_id: 'pdf.basic_structure' }],
    });
    expect(eofFail.passed).toBe(false);
    expect(eofFail.checks[0]?.summary_ref).toBe('pdf_missing_eof');

    const encrypted = makePdf({ objectBody: '<< /Type /Catalog /Encrypt 2 0 R >>' });
    const encryptedResult = await runDeterministicAcceptance({
      runId: 'run_pdf_encrypted',
      targets: [
        { title: 'locked.pdf', kind: 'pdf_document', contentBase64: encrypted.toString('base64') },
      ],
      checkCriteria: [{ check_id: 'pdf.basic_structure' }],
    });
    expect(encryptedResult.passed).toBe(false);
    expect(encryptedResult.status).toBe('unavailable');
    expect(encryptedResult.checks[0]?.summary_ref).toBe('pdf_encrypted');

    const objStm = makePdf({ objectBody: '<< /Type /ObjStm /N 1 >>' });
    const objStmResult = await runDeterministicAcceptance({
      runId: 'run_pdf_objstm',
      targets: [
        { title: 'compressed.pdf', kind: 'pdf_document', contentBase64: objStm.toString('base64') },
      ],
      checkCriteria: [{ check_id: 'pdf.basic_structure' }],
    });
    expect(objStmResult.passed).toBe(false);
    expect(objStmResult.status).toBe('unavailable');
    expect(objStmResult.checks[0]?.summary_ref).toBe('pdf_object_stream_compressed');

    const noObjects = makePdf({ objectBody: '<< /Type /Catalog >>' });
    const noObjText = noObjects.toString('latin1').replace(/\d+ 0 obj/, 'catalog');
    const noObjResult = await runDeterministicAcceptance({
      runId: 'run_pdf_no_objects',
      targets: [
        {
          title: 'empty.pdf',
          kind: 'pdf_document',
          contentBase64: Buffer.from(noObjText, 'latin1').toString('base64'),
        },
      ],
      checkCriteria: [{ check_id: 'pdf.basic_structure' }],
    });
    expect(noObjResult.passed).toBe(false);
    expect(noObjResult.checks[0]?.summary_ref).toBe('pdf_no_objects');
  });

  it('checks media magic and container durations (WAV/MP4/WebM) with not_applicable for unreliable formats', async () => {
    const wav = makeWav(1000);
    const wavOk = await runDeterministicAcceptance({
      runId: 'run_wav_ok',
      targets: [
        {
          title: 'voice.wav',
          kind: 'audio_file',
          mimeType: 'audio/wav',
          contentBase64: wav.toString('base64'),
        },
      ],
    });
    expect(wavOk.passed).toBe(true);
    expect(wavOk.checks.find((c) => c.check_id === 'media.magic_matches')?.summary_ref).toBe(
      'magic:wav',
    );
    expect(
      wavOk.checks.find((c) => c.check_id === 'media.container_duration_parseable')?.summary_ref,
    ).toBe('duration_ms:1000');

    const mp4 = makeMp4(2500);
    const mp4Ok = await runDeterministicAcceptance({
      runId: 'run_mp4_ok',
      targets: [
        {
          title: 'clip.mp4',
          kind: 'video_file',
          mimeType: 'video/mp4',
          contentBase64: mp4.toString('base64'),
        },
      ],
    });
    expect(mp4Ok.passed).toBe(true);
    expect(mp4Ok.checks.find((c) => c.check_id === 'media.magic_matches')?.summary_ref).toBe(
      'magic:mp4',
    );
    expect(
      mp4Ok.checks.find((c) => c.check_id === 'media.container_duration_parseable')?.summary_ref,
    ).toBe('duration_ms:2500');

    const webm = makeWebm(2500);
    const webmOk = await runDeterministicAcceptance({
      runId: 'run_webm_ok',
      targets: [
        {
          title: 'clip.webm',
          kind: 'video_file',
          mimeType: 'video/webm',
          contentBase64: webm.toString('base64'),
        },
      ],
    });
    expect(webmOk.passed).toBe(true);
    expect(webmOk.checks.find((c) => c.check_id === 'media.magic_matches')?.summary_ref).toBe(
      'magic:webm',
    );
    expect(
      webmOk.checks.find((c) => c.check_id === 'media.container_duration_parseable')?.summary_ref,
    ).toBe('duration_ms:2500');

    const mp3 = Buffer.from('ID3\x04\x00\x00\x00\x00\x00\x00', 'latin1');
    const mp3Ok = await runDeterministicAcceptance({
      runId: 'run_mp3_ok',
      targets: [
        {
          title: 'track.mp3',
          kind: 'audio_file',
          mimeType: 'audio/mpeg',
          contentBase64: mp3.toString('base64'),
        },
      ],
    });
    expect(mp3Ok.passed).toBe(true);
    expect(
      mp3Ok.checks.find((c) => c.check_id === 'media.container_duration_parseable')?.status,
    ).toBe('not_applicable');
    expect(
      mp3Ok.checks.find((c) => c.check_id === 'media.container_duration_parseable')?.summary_ref,
    ).toBe('duration_not_applicable:mp3');

    const mismatch = await runDeterministicAcceptance({
      runId: 'run_media_mismatch',
      targets: [
        {
          title: 'clip.mp4',
          kind: 'video_file',
          mimeType: 'video/webm',
          contentBase64: mp4.toString('base64'),
        },
      ],
      checkCriteria: [{ check_id: 'media.magic_matches' }],
    });
    expect(mismatch.passed).toBe(false);
    expect(mismatch.checks[0]?.summary_ref).toContain('magic_mismatch');

    const badWav = Buffer.from('RIFFxxxxWAVEbroken', 'latin1');
    const badWavResult = await runDeterministicAcceptance({
      runId: 'run_wav_bad',
      targets: [{ title: 'bad.wav', kind: 'audio_file', contentBase64: badWav.toString('base64') }],
      checkCriteria: [{ check_id: 'media.container_duration_parseable' }],
    });
    expect(badWavResult.passed).toBe(false);
    expect(badWavResult.failure_class).toBe('deliverable_defect');

    const durationBounds = await runDeterministicAcceptance({
      runId: 'run_wav_bounds',
      targets: [{ title: 'voice.wav', kind: 'audio_file', contentBase64: wav.toString('base64') }],
      checkCriteria: [
        {
          check_id: 'media.container_duration_parseable',
          params: { min_duration_ms: 2000, max_duration_ms: 5000 },
        },
      ],
    });
    expect(durationBounds.passed).toBe(false);
    expect(durationBounds.checks[0]?.summary_ref).toContain('duration_out_of_bounds');

    const boundsOnMp3 = await runDeterministicAcceptance({
      runId: 'run_mp3_bounds',
      targets: [{ title: 'track.mp3', kind: 'audio_file', contentBase64: mp3.toString('base64') }],
      checkCriteria: [
        { check_id: 'media.container_duration_parseable', params: { max_duration_ms: 5000 } },
      ],
    });
    expect(boundsOnMp3.passed).toBe(false);
    expect(boundsOnMp3.status).toBe('unavailable');
    expect(boundsOnMp3.checks[0]?.summary_ref).toContain('duration_bounds_unverifiable');
  });

  it('rejects explicit family criteria for kinds without allowed checks and derives defaults through observer', async () => {
    const bypassPatch = await runDeterministicAcceptance({
      runId: 'run_family_bypass_patch',
      targets: [{ title: 'fix.diff', kind: 'code_patch', content: '--- a\n+++ b\n' }],
      checkCriteria: [{ check_id: 'doc.file_exists' }],
    });
    expect(bypassPatch.passed).toBe(false);
    expect(bypassPatch.checks.some((c) => c.summary_ref === 'invalid_check_criteria')).toBe(true);

    const bypassUnknown = await runDeterministicAcceptance({
      runId: 'run_family_bypass_unknown',
      targets: [{ title: 'blob.bin', kind: 'mystery_binary', content: 'abc' }],
      checkCriteria: [{ check_id: 'doc.file_exists' }],
    });
    expect(bypassUnknown.passed).toBe(false);
    expect(bypassUnknown.checks.some((c) => c.summary_ref === 'invalid_check_criteria')).toBe(true);

    const wrongFamilyTarget = await runDeterministicAcceptance({
      runId: 'run_family_wrong_target_check',
      targets: [
        {
          title: 'report.md',
          kind: 'markdown_document',
          content: '# ok',
          checks: [{ check_id: 'web.syntax_parse' }],
        },
      ],
    });
    expect(wrongFamilyTarget.passed).toBe(false);
    expect(wrongFamilyTarget.checks.some((c) => c.summary_ref === 'invalid_check_criteria')).toBe(
      true,
    );

    const db = openAiloraDatabase({ dbPath: ':memory:' });
    try {
      runMigrations(db);
      const store = new RunStore(db);
      const run = store.spawnRun({
        schema_version: '1.0',
        idempotency_key: 'watch-pdf-default',
        trace_id: 'tr_pdf_default',
        thread_id: 'thread_main',
        session_key: 'ailora:web:thread_main',
        title: '生成 PDF',
        intent: '生成 PDF',
        acceptance_criteria: [],
        mode: 'react',
        credential_scope: [],
        constraints: { max_rounds: 3, max_cost_usd: 1.0, timeout_ms: 60_000, durability: 'async' },
        input_refs: [],
        verification_brief: {
          deliverable_count: 1,
          artifact_kind: 'pdf_document',
          artifact_kinds: ['pdf_document'],
        },
      }).run;
      expect(run.verification_route).toBe('human_checkpoint');
      expect(run.route_rule_id).toBe('R-HUMAN-01');
      expect(run.route_human_checkpoint_required).toBe(1);
      expect(JSON.parse(run.route_human_checkpoint_reasons_json ?? '[]')).toEqual([
        'human_only_artifact_kind',
      ]);
      store.transitionRun(run.id, 'running');
      store.transitionRun(run.id, 'completed');
      const observer = new WatchObserver(db);
      const pdf = makePdf();
      const inspection = await observer.inspectAcceptance(run.id, 'tr_pdf_default', {
        artifacts: [
          {
            artifactId: 'lib_pdf_1',
            title: 'report.pdf',
            kind: 'pdf_document',
            contentBase64: pdf.toString('base64'),
          },
        ],
      });
      expect(inspection.passed).toBe(true);
      expect(inspection.checks.map((c) => c.check_id).sort()).toEqual(
        [
          'pdf.file_exists_readable',
          'pdf.size_within_limit',
          'pdf.header_valid',
          'pdf.basic_structure',
        ].sort(),
      );
    } finally {
      db.close();
    }
  });
});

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
});

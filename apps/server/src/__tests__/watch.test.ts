import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { openAiloraDatabase, runMigrations, withImmediateTx } from '../db/index.js';
import { runCompatCutover } from '../interaction/compat-cutover-migration.js';
import type { ModelGateway } from '../llm/index.js';
import { RunStore } from '../orchestrator/index.js';
import { WatchObserver, projectRunFootprint, runDeterministicAcceptance } from '../watch/index.js';

describe('apps/server READ-ONLY WATCH Observer (4 concerns + zero side mutations)', () => {
  it('detects liveness stall, loop streak, 80%/100% cost budget, reopen circuit breaker, and deduplicates findings without mutating runs or messages', async () => {
    const db = openAiloraDatabase({ dbPath: ':memory:' });
    try {
      runMigrations(db);
      const store = new RunStore(db);
      const observer = new WatchObserver(db, {
        stallThresholdMs: 60_000,
        maxConsecutiveDuplicateSteps: 3,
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
            timeout_ms: 120_000,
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
               status, started_at, finished_at
             ) VALUES (?, ?, ?, 'fetch_url', 'http.get', ?, 'succeeded', ?, ?)`,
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

      // Run inspectAll 2 minutes later (triggers liveness + progress loop + cost 80% + circuit breaker)
      const firstFindings = observer.inspectAll(Date.parse('2026-12-12T10:02:30.000Z'));
      const concerns = new Set(firstFindings.map((f) => f.concern));
      expect(concerns.has('liveness')).toBe(true);
      expect(concerns.has('progress')).toBe(true);
      expect(concerns.has('cost')).toBe(true);
      expect(concerns.has('acceptance')).toBe(true);

      // Second pass at same moment deduplicates cleanly
      const secondFindings = observer.inspectAll(Date.parse('2026-12-12T10:02:30.000Z'));
      expect(secondFindings).toHaveLength(0);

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

      // Advisory signals written to router_signals
      const signals = db
        .prepare('SELECT lane, signal_type FROM router_signals WHERE run_id = ?')
        .all(run.id) as Array<{ lane: string; signal_type: string }>;
      expect(
        signals.some((s) => s.signal_type === 'watch.loop_detected' && s.lane === 'urgent'),
      ).toBe(true);
      expect(
        signals.some((s) => s.signal_type === 'watch.cost_exceeded' && s.lane === 'urgent'),
      ).toBe(true);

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
      browserBridge: {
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
      browserBridge: {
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
      browserBridge: {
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
      let llmCalls = 0;
      const throwingGateway = {
        isScenarioReady: () => true,
        isTierReady: () => true,
        generateText: async () => {
          llmCalls += 1;
          throw new Error('deterministic check must never call an LLM');
        },
      };
      const observer = new WatchObserver(db, {
        gateway: throwingGateway as unknown as ModelGateway,
      });
      const result = await observer.inspectAcceptance(run.id, 'tr-det-gate', {
        artifacts: [{ title: 'note.md', kind: 'markdown_document', content: '正文内容' }],
        checkCriteria: [{ check_id: 'doc.non_empty' }],
      });
      expect(result.passed).toBe(true);
      expect(result.status).toBe('passed');
      expect(result.checks.map((c) => c.check_id)).toEqual(['doc.non_empty']);
      expect(llmCalls).toBe(0);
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
      expect(llmCalls).toBe(0);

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
      expect(llmCalls).toBe(0);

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
      expect(llmCalls).toBe(0);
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
      const coordinator = store.spawnRun({
        schema_version: '1.0',
        idempotency_key: 'watch-footprint-parent',
        trace_id: 'tr_fp',
        thread_id: 'thread_main',
        session_key: 'ailora:web:thread_main',
        title: '协调父任务',
        intent: '协调',
        acceptance_criteria: [],
        mode: 'react',
        credential_scope: [],
        constraints: { max_rounds: 4, max_cost_usd: 1.0, timeout_ms: 60_000, durability: 'async' },
        input_refs: [],
        agent_role: 'coordinator',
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
        parent_run_id: coordinator.id,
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
        parent_run_id: coordinator.id,
        agent_role: 'verifier',
      }).run;
      const projection = projectRunFootprint(db, coordinator.id);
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

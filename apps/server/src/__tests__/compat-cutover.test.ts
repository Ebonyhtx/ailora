import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { AiloraError } from '@ailora/protocol';
import { openAiloraDatabase, runMigrations, withImmediateTx } from '../db/index.js';
import {
  getCompatCutoverStatus,
  resetCompatCutoverState,
  runCompatCutover,
  verifyCompatCutoverData,
} from '../interaction/compat-cutover-migration.js';
import { RunStore } from '../orchestrator/index.js';

function seedRun(db: ReturnType<typeof openAiloraDatabase>, key = 'compat:seed'): string {
  const store = new RunStore(db);
  return store.spawnRun({
    schema_version: '1.0',
    idempotency_key: key,
    trace_id: `tr_${key}`,
    thread_id: 'thread_main',
    session_key: 'ailora:web:thread_main',
    title: '兼容切版测试',
    intent: '兼容切版测试',
    acceptance_criteria: [],
    mode: 'react',
    credential_scope: [],
    constraints: { max_rounds: 4, max_cost_usd: 1, timeout_ms: 60_000, durability: 'async' },
    input_refs: [],
  }).run.id;
}

function seedLegacyData(db: ReturnType<typeof openAiloraDatabase>, runId: string): void {
  const legacy = '旧文本。</summary>\n<｜｜DSML｜｜ parameter name="x">["a"]';
  const now = '2026-12-17T02:00:00.000Z';
  withImmediateTx(db, () => {
    db.prepare(
      `INSERT INTO legacy_run_handoffs_archive (
         id, run_id, parent_run_id, thread_id, goal, status, summary_md, content_hash,
         artifacts_json, evidence_json, acceptance, freshness_json, suggested_delivery,
         decision, delivery_status, created_at, updated_at, structured_json
       ) VALUES ('hnd_compat_legacy', ?, NULL, 'thread_main', ?, 'completed', ?, 'hash_compat',
                 '[]', '[]', 'passed', '{}', 'inline', 'send', 'delivered', ?, ?, '')`,
    ).run(runId, `目标 ${legacy}`, legacy, now, now);
    db.prepare(
      `INSERT INTO messages (id, thread_id, role, content_json, run_id, created_at)
       VALUES ('msg_compat_legacy', 'thread_main', 'ailora', ?, ?, ?)`,
    ).run(JSON.stringify({ text: legacy }), runId, now);
    db.prepare(
      `INSERT INTO messages_fts (message_id, thread_id, body_text)
       VALUES ('msg_compat_legacy', 'thread_main', ?)`,
    ).run(legacy);
    db.prepare(
      `INSERT INTO event_log (event_type, entity_type, entity_id, payload_json, is_tombstone, created_at)
       VALUES ('message.created', 'message', 'msg_compat_legacy', ?, 0, ?)`,
    ).run(
      JSON.stringify({
        message_id: 'msg_compat_legacy',
        thread_id: 'thread_main',
        role: 'ailora',
        content: { text: legacy },
      }),
      now,
    );
    db.prepare('UPDATE runs SET summary_md = ? WHERE id = ?').run(legacy, runId);
    db.prepare(
      `INSERT INTO run_steps (
         id, run_id, step_index, name, capability, status, idempotency_key,
         started_at, finished_at, detail_md
       ) VALUES ('step_compat_legacy', ?, 0, ?, 'worker.read', 'succeeded',
                 'idem_compat_legacy', ?, ?, ?)`,
    ).run(runId, `步骤 ${legacy}`, now, now, `详情 ${legacy}`);
    db.prepare(
      `INSERT INTO run_plan_steps (
         id, run_id, seq, title, summary, status, acceptance_criterion, updated_at
       ) VALUES ('plan_compat_legacy', ?, 1, ?, ?, 'done', ?, ?)`,
    ).run(runId, `计划 ${legacy}`, `摘要 ${legacy}`, `验收 ${legacy}`, now);
    db.prepare(
      `INSERT INTO thread_summaries (id, thread_id, up_to_message_id, summary_md, token_count, created_at)
       VALUES ('sum_compat_legacy', 'thread_main', 'msg_compat_legacy', ?, 10, ?)`,
    ).run(`线程摘要 ${legacy}`, now);
    db.prepare(
      `INSERT INTO watch_findings (
         id, run_id, concern, severity, fingerprint, summary, details_json, status, created_at, updated_at
       ) VALUES ('wf_compat_legacy', ?, 'progress', 'warn', 'compat_fp', ?, '{}', 'open', ?, ?)`,
    ).run(runId, `观察 ${legacy}`, now, now);
    db.prepare(
      `INSERT INTO boards (
         id, slug, title, icon, kind, pinned_to_rail, sort_order, config_json,
         source_run_id, deliverable_key, created_at, updated_at
       ) VALUES ('brd_compat_legacy', 'compat-app', '旧应用', 'app', 'html_app', 1, 0, ?,
                 NULL, 'app', ?, ?)`,
    ).run(
      JSON.stringify({
        source_run_id: runId,
        deliverable_key: 'compat-app',
        theme: 'cotton-paper',
      }),
      now,
      now,
    );
    db.prepare(
      `INSERT INTO router_signals (
         id, lane, source_layer, signal_type, thread_id, run_id, payload_json, status,
         attempts, available_at, created_at, updated_at
       ) VALUES ('sig_compat_legacy', 'background', 'worker', 'attention.run_completed',
                 'thread_main', ?, ?, 'pending', 0, ?, ?, ?)`,
    ).run(runId, JSON.stringify({ title: '旧通知', status: 'completed' }), now, now, now);
  });
}

describe('ADR-0043 release N compatibility cutover', () => {
  it('archives raw legacy handoffs and canonicalizes covered data idempotently', () => {
    const db = openAiloraDatabase({ dbPath: ':memory:' });
    try {
      runMigrations(db);
      const runId = seedRun(db);
      seedLegacyData(db, runId);

      const first = runCompatCutover(db, { nowIso: '2026-12-17T02:10:00.000Z' });
      expect(first.status.stage).toBe('N+1');
      expect(first.legacyHandoffRows).toBe(1);
      expect(first.drainedSignals).toBe(1);
      expect(first.status.pendingLegacySignals).toBe(0);
      expect(first.status.verifiedAt).toBe('2026-12-17T02:10:00.000Z');
      expect(first.status.legacyBackfillCompletedAt).toBe('2026-12-17T02:10:00.000Z');
      expect(first.status.archiveCompletedAt).toBe('2026-12-17T02:10:00.000Z');

      // Archive-only legacy table row remains raw and untouched after N+1 conversion.
      const legacyHandoff = db
        .prepare(
          "SELECT summary_md, structured_json FROM legacy_run_handoffs_archive WHERE id = 'hnd_compat_legacy'",
        )
        .get() as { summary_md: string; structured_json: string };
      expect(legacyHandoff.summary_md).toContain('DSML');
      expect(legacyHandoff.structured_json).toBe('');
      // Raw legacy row is archived verbatim in legacy_data_archive.
      const archivedHandoff = db
        .prepare(
          "SELECT payload_json FROM legacy_data_archive WHERE dataset = 'run_handoffs' AND entity_id = 'hnd_compat_legacy'",
        )
        .get() as { payload_json: string } | undefined;
      expect(archivedHandoff).toBeTruthy();
      expect(JSON.parse(archivedHandoff!.payload_json).summary_md).toContain('DSML');
      // No fabricated structured handoff row.
      const canonicalCount = (
        db.prepare('SELECT COUNT(*) AS cnt FROM subagent_handoffs').get() as { cnt: number }
      ).cnt;
      expect(canonicalCount).toBe(0);

      const message = db
        .prepare("SELECT content_json FROM messages WHERE id = 'msg_compat_legacy'")
        .get() as { content_json: string };
      expect(JSON.parse(message.content_json).text).toBe('旧文本。');
      const fts = db
        .prepare("SELECT body_text FROM messages_fts WHERE message_id = 'msg_compat_legacy'")
        .get() as { body_text: string };
      expect(fts.body_text).toBe('旧文本。');
      const eventRow = db
        .prepare(
          "SELECT payload_json FROM event_log WHERE entity_type = 'message' AND entity_id = 'msg_compat_legacy'",
        )
        .get() as { payload_json: string };
      expect(JSON.parse(eventRow.payload_json).content.text).toBe('旧文本。');
      const runSummary = db.prepare('SELECT summary_md FROM runs WHERE id = ?').get(runId) as {
        summary_md: string;
      };
      expect(runSummary.summary_md).toBe('旧文本。');
      const step = db
        .prepare("SELECT name, detail_md FROM run_steps WHERE id = 'step_compat_legacy'")
        .get() as { name: string; detail_md: string };
      expect(step).toEqual({ name: '步骤 旧文本。', detail_md: '详情 旧文本。' });
      const planStep = db
        .prepare(
          "SELECT title, summary, acceptance_criterion FROM run_plan_steps WHERE id = 'plan_compat_legacy'",
        )
        .get() as { title: string; summary: string; acceptance_criterion: string };
      expect(planStep).toEqual({
        title: '计划 旧文本。',
        summary: '摘要 旧文本。',
        acceptance_criterion: '验收 旧文本。',
      });
      const threadSummary = db
        .prepare("SELECT summary_md FROM thread_summaries WHERE id = 'sum_compat_legacy'")
        .get() as { summary_md: string };
      expect(threadSummary.summary_md).toBe('线程摘要 旧文本。');
      const finding = db
        .prepare("SELECT summary FROM watch_findings WHERE id = 'wf_compat_legacy'")
        .get() as { summary: string };
      expect(finding.summary).toBe('观察 旧文本。');

      const board = db
        .prepare(
          "SELECT config_json, source_run_id, deliverable_key FROM boards WHERE id = 'brd_compat_legacy'",
        )
        .get() as { config_json: string; source_run_id: string | null; deliverable_key: string };
      expect(board.source_run_id).toBe(runId);
      expect(board.deliverable_key).toBe('compat-app');
      const boardConfig = JSON.parse(board.config_json) as Record<string, unknown>;
      expect(boardConfig.theme).toBe('cotton-paper');
      expect('source_run_id' in boardConfig).toBe(false);
      expect('deliverable_key' in boardConfig).toBe(false);

      const signal = db
        .prepare("SELECT status FROM router_signals WHERE id = 'sig_compat_legacy'")
        .get() as { status: string };
      expect(signal.status).toBe('done');
      const archivedSignal = db
        .prepare(
          "SELECT payload_json FROM legacy_data_archive WHERE dataset = 'router_signals' AND entity_id = 'sig_compat_legacy'",
        )
        .get() as { payload_json: string } | undefined;
      expect(archivedSignal).toBeTruthy();

      // Archive table contains raw originals for every changed dataset.
      const archivedMessage = db
        .prepare(
          "SELECT payload_json FROM legacy_data_archive WHERE dataset = 'messages' AND entity_id = 'msg_compat_legacy'",
        )
        .get() as { payload_json: string } | undefined;
      expect(archivedMessage).toBeTruthy();
      expect(JSON.parse(archivedMessage!.payload_json).content_json).toContain('DSML');

      const second = runCompatCutover(db, { nowIso: '2026-12-17T02:11:00.000Z' });
      expect(second.archived).toBe(0);
      expect(second.canonicalized).toBe(0);
      expect(second.drainedSignals).toBe(0);
      expect(second.status.archiveRows).toBe(first.status.archiveRows);
      expect(second.status.verifiedAt).toBe('2026-12-17T02:11:00.000Z');
      expect(() => verifyCompatCutoverData(db)).not.toThrow();
    } finally {
      db.close();
    }
  });

  it('fails closed on a stage mismatch and when canonical verification detects drift', () => {
    const db = openAiloraDatabase({ dbPath: ':memory:' });
    try {
      runMigrations(db);
      const runId = seedRun(db, 'compat:fail-closed');
      seedLegacyData(db, runId);
      runCompatCutover(db);
      db.prepare("UPDATE messages SET content_json = ? WHERE id = 'msg_compat_legacy'").run(
        JSON.stringify({ text: '旧文本。</summary>\n<｜｜DSML｜｜x>[' }),
      );
      expect(() => verifyCompatCutoverData(db)).toThrowError(AiloraError);
      // Re-running backfill heals canonical drift and passes verification again.
      expect(() => runCompatCutover(db)).not.toThrow();
      const healed = db
        .prepare("SELECT content_json FROM messages WHERE id = 'msg_compat_legacy'")
        .get() as { content_json: string };
      expect(JSON.parse(healed.content_json).text).toBe('旧文本。');

      // A corrupted archive digest cannot be healed by re-running backfill (archive rows are
      // immutable once written), so startup/verify fails closed.
      db.prepare(
        "UPDATE legacy_data_archive SET sha256 = 'tampered' WHERE dataset = 'run_handoffs' AND entity_id = 'hnd_compat_legacy'",
      ).run();
      expect(() => runCompatCutover(db)).toThrowError(/not archived/);

      db.prepare("UPDATE compat_cutover SET stage = 'N' WHERE id = 1").run();
      expect(() => runCompatCutover(db)).toThrowError(/stage mismatch/);
      expect(getCompatCutoverStatus(db).stage).toBe('N');
    } finally {
      db.close();
    }
  });

  it('Day-0 reset clears compat tables and resets the cutover marker to the release stage', () => {
    const db = openAiloraDatabase({ dbPath: ':memory:' });
    try {
      runMigrations(db);
      const runId = seedRun(db, 'compat:reset');
      seedLegacyData(db, runId);
      runCompatCutover(db);
      withImmediateTx(db, () => {
        resetCompatCutoverState(db, '2026-12-17T03:00:00.000Z');
      });
      const status = getCompatCutoverStatus(db);
      expect(status.stage).toBe('N+1');
      expect(status.archiveRows).toBe(0);
      expect(status.legacyHandoffRows).toBe(0);
      expect(status.pendingLegacySignals).toBe(0);
      expect(status.verifiedAt).toBe('2026-12-17T03:00:00.000Z');
    } finally {
      db.close();
    }
  });

  it('archives legacy attention signals when migration 0032 runs before the startup cutover', () => {
    const sourceDir = join(process.cwd(), 'src/db/migrations');
    const dir = mkdtempSync(join(tmpdir(), 'ailora-compat-0032-'));
    const partialDir = join(dir, 'migrations');
    mkdirSync(partialDir, { recursive: true });
    for (const name of readdirSync(sourceDir).filter((n) => /^\d{4}_.+\.sql$/.test(n))) {
      if (name.startsWith('0032_')) continue;
      writeFileSync(join(partialDir, name), readFileSync(join(sourceDir, name), 'utf8'), 'utf8');
    }
    const db = openAiloraDatabase({ dbPath: ':memory:' });
    try {
      runMigrations(db, partialDir);
      const runId = seedRun(db, 'compat:upgrade-attention');
      const now = '2026-12-18T02:00:00.000Z';
      withImmediateTx(db, () => {
        const insert = db.prepare(
          `INSERT INTO router_signals (
             id, lane, source_layer, signal_type, thread_id, run_id, payload_json, status,
             attempts, available_at, created_at, updated_at
           ) VALUES (?, 'background', 'worker', 'attention.run_completed',
                     'thread_main', ?, ?, ?, 0, ?, ?, ?)`,
        );
        insert.run(
          'sig_upgrade_attention',
          runId,
          JSON.stringify({ title: '旧通知', status: 'completed' }),
          'pending',
          now,
          now,
          now,
        );
        insert.run(
          'sig_upgrade_attention_processing',
          runId,
          JSON.stringify({ title: '旧处理中通知', status: 'completed' }),
          'processing',
          now,
          now,
          now,
        );
      });
      const applied = runMigrations(db, sourceDir);
      expect(applied.map((m) => m.version)).toContain('0032');
      const preserved = db
        .prepare(
          "SELECT id, status FROM router_signals WHERE id LIKE 'sig_upgrade_attention%' ORDER BY id",
        )
        .all() as Array<{ id: string; status: string }>;
      expect(preserved).toEqual([
        { id: 'sig_upgrade_attention', status: 'pending' },
        { id: 'sig_upgrade_attention_processing', status: 'processing' },
      ]);

      const result = runCompatCutover(db, { nowIso: '2026-12-18T02:05:00.000Z' });
      expect(result.drainedSignals).toBe(2);
      const drained = db
        .prepare("SELECT status FROM router_signals WHERE id LIKE 'sig_upgrade_attention%'")
        .all() as Array<{ status: string }>;
      expect(drained.every((row) => row.status === 'done')).toBe(true);
      const archived = db
        .prepare(
          "SELECT entity_id, payload_json FROM legacy_data_archive WHERE dataset = 'router_signals' AND entity_id LIKE 'sig_upgrade_attention%' ORDER BY entity_id",
        )
        .all() as Array<{ entity_id: string; payload_json: string }>;
      expect(archived).toHaveLength(2);
      expect(JSON.parse(archived[0]!.payload_json).payload_json).toContain('旧通知');
      expect(JSON.parse(archived[1]!.payload_json).payload_json).toContain('旧处理中通知');
      expect(() => verifyCompatCutoverData(db)).not.toThrow();
    } finally {
      db.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

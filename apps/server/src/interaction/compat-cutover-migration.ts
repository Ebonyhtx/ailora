import { createHash } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import { AiloraError, COMPAT_RELEASE_STAGE, type CompatReleaseStage } from '@ailora/protocol';
import { withImmediateTx } from '../db/index.js';
import { projectModelText } from '../llm/index.js';
import { projectReplyText } from './reply-projection.js';

const LEGACY_PRESERVE_REPLACEMENT_KEY = 'preserve_replacement_char';

function projectLegacyAiloraContentJson(contentJson: string): string {
  let parsed: unknown;
  try {
    parsed = JSON.parse(contentJson) as unknown;
  } catch {
    return contentJson;
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return contentJson;
  const content = parsed as Record<string, unknown>;
  const hadMarker = content[LEGACY_PRESERVE_REPLACEMENT_KEY] === true;
  const text = content['text'];
  if (typeof text !== 'string') {
    if (!hadMarker) return contentJson;
    const next = { ...content };
    delete next[LEGACY_PRESERVE_REPLACEMENT_KEY];
    return JSON.stringify(next);
  }
  const cleaned = projectReplyText(text, { allowReplacementChar: hadMarker });
  const next: Record<string, unknown> = { ...content, text: cleaned };
  delete next[LEGACY_PRESERVE_REPLACEMENT_KEY];
  const hadKey = Object.prototype.hasOwnProperty.call(content, LEGACY_PRESERVE_REPLACEMENT_KEY);
  if (cleaned === text && !hadKey) return contentJson;
  return JSON.stringify(next);
}

function projectLegacyEventPayload(payload: Record<string, unknown>): Record<string, unknown> {
  if (payload['role'] !== 'ailora') return payload;
  const content = payload['content'];
  if (!content || typeof content !== 'object' || Array.isArray(content)) return payload;
  const rawContent = content as Record<string, unknown>;
  const hadMarker = rawContent[LEGACY_PRESERVE_REPLACEMENT_KEY] === true;
  const text = rawContent['text'];
  if (typeof text !== 'string') return payload;
  const cleaned = projectReplyText(text, { allowReplacementChar: hadMarker });
  if (cleaned === text && !hadMarker) return payload;
  const nextContent: Record<string, unknown> = { ...rawContent, text: cleaned };
  delete nextContent[LEGACY_PRESERVE_REPLACEMENT_KEY];
  return { ...payload, content: nextContent };
}

/**
 * ADR-0043 one-time compatibility cutover (release N -> N+1).
 *
 * This module is the only allowlisted reader of frozen legacy storage. Startup runs it
 * fail-closed after migrations; the CLI (`scripts/compat-cutover.mjs`) exposes the same
 * idempotent backfill/archive/verify for offline audits.
 *
 * Covered data:
 * - raw `run_handoffs` rows are archived verbatim (never synthesized into a structured handoff);
 * - persisted Ailora message/event/run-summary/plan/step/thread-summary/watch-finding text is
 *   canonicalized through the single projection boundary and originals are archived;
 * - board `config_json` duplicate `source_run_id`/`deliverable_key` keys are copied into their
 *   columns and removed from live config (original row archived);
 * - pending legacy `attention.run_completed` router signals are archived and marked done.
 */

export interface CompatCutoverStatus {
  readonly stage: CompatReleaseStage;
  readonly legacyBackfillCompletedAt: string | null;
  readonly archiveCompletedAt: string | null;
  readonly verifiedAt: string | null;
  readonly updatedAt: string | null;
  readonly archiveRows: number;
  readonly pendingLegacySignals: number;
  readonly legacyHandoffRows: number;
}

export interface CompatCutoverResult {
  readonly status: CompatCutoverStatus;
  readonly archived: number;
  readonly canonicalized: number;
  readonly drainedSignals: number;
  readonly legacyHandoffRows: number;
}

interface LegacyHandoffRowRecord {
  readonly id: string;
  readonly run_id: string;
}

interface BoardRowRecord {
  readonly id: string;
  readonly config_json: string;
  readonly source_run_id: string | null;
  readonly deliverable_key: string;
}

function sha256Hex(value: string): string {
  return createHash('sha256').update(value, 'utf8').digest('hex');
}

function tableExists(db: DatabaseSync, table: string): boolean {
  const row = db
    .prepare("SELECT 1 AS found FROM sqlite_master WHERE type = 'table' AND name = ?")
    .get(table) as { found: number } | undefined;
  return Boolean(row);
}

function readCompatStage(db: DatabaseSync): CompatReleaseStage {
  if (!tableExists(db, 'compat_cutover')) {
    throw new AiloraError('ERR_TX_INVARIANT', 'compat_cutover table is missing (migration 0019)');
  }
  const row = db.prepare('SELECT * FROM compat_cutover WHERE id = 1').get() as
    | {
        stage: string;
        legacy_backfill_completed_at: string | null;
        archive_completed_at: string | null;
        verified_at: string | null;
        updated_at: string | null;
      }
    | undefined;
  if (!row) {
    throw new AiloraError('ERR_TX_INVARIANT', 'compat_cutover singleton row is missing');
  }
  if (row.stage !== 'N' && row.stage !== 'N+1') {
    throw new AiloraError('ERR_TX_INVARIANT', `Invalid compat_cutover stage "${row.stage}"`);
  }
  return row.stage;
}

/**
 * Legacy handoff rows live in `run_handoffs` in release N and in the renamed archive-only
 * `legacy_run_handoffs_archive` table in release N+1.
 */
function legacyHandoffSourceTable(
  db: DatabaseSync,
): 'run_handoffs' | 'legacy_run_handoffs_archive' | null {
  if (tableExists(db, 'run_handoffs')) return 'run_handoffs';
  if (tableExists(db, 'legacy_run_handoffs_archive')) return 'legacy_run_handoffs_archive';
  return null;
}

function archiveRawRow(
  db: DatabaseSync,
  dataset: string,
  entityId: string,
  payload: Record<string, unknown>,
  nowIso: string,
): boolean {
  const payloadJson = JSON.stringify(payload);
  const existing = db
    .prepare('SELECT 1 AS found FROM legacy_data_archive WHERE dataset = ? AND entity_id = ?')
    .get(dataset, entityId) as { found: number } | undefined;
  if (existing) return false;
  db.prepare(
    `INSERT INTO legacy_data_archive (dataset, entity_id, payload_json, sha256, archived_at)
     VALUES (?, ?, ?, ?, ?)`,
  ).run(dataset, entityId, payloadJson, sha256Hex(payloadJson), nowIso);
  return true;
}

function canonicalizeRowTextColumns(
  db: DatabaseSync,
  input: {
    readonly table: string;
    readonly columns: readonly string[];
    readonly projector: (raw: string) => string;
    readonly nowIso: string;
    readonly where?: string;
  },
): { archived: number; canonicalized: number } {
  if (!tableExists(db, input.table)) return { archived: 0, canonicalized: 0 };
  const where = input.where ? ` WHERE ${input.where}` : '';
  const rows = db.prepare(`SELECT * FROM ${input.table}${where}`).all() as unknown as Record<
    string,
    unknown
  >[];
  let archived = 0;
  let canonicalized = 0;
  for (const row of rows) {
    const nextValues: Array<[string, string]> = [];
    for (const column of input.columns) {
      const value = row[column];
      if (typeof value !== 'string') continue;
      const projected = input.projector(value);
      if (projected !== value) nextValues.push([column, projected]);
    }
    if (nextValues.length === 0) continue;
    const id = row['id'];
    if (typeof id !== 'string' || id.length === 0) {
      throw new AiloraError('ERR_TX_INVARIANT', `Cannot archive ${input.table} row without id`);
    }
    if (archiveRawRow(db, input.table, id, row, input.nowIso)) archived += 1;
    const assignments = nextValues.map(([column]) => `${column} = ?`).join(', ');
    db.prepare(`UPDATE ${input.table} SET ${assignments} WHERE id = ?`).run(
      ...nextValues.map(([, value]) => value),
      id,
    );
    canonicalized += 1;
  }
  return { archived, canonicalized };
}

function canonicalizeMessageRows(
  db: DatabaseSync,
  nowIso: string,
): { archived: number; canonicalized: number } {
  const rows = db
    .prepare("SELECT * FROM messages WHERE role = 'ailora'")
    .all() as unknown as Record<string, unknown>[];
  let archived = 0;
  let canonicalized = 0;
  const updateFts = db.prepare('UPDATE messages_fts SET body_text = ? WHERE message_id = ?');
  for (const row of rows) {
    const contentJson = row['content_json'];
    if (typeof contentJson !== 'string') continue;
    const projected = projectLegacyAiloraContentJson(contentJson);
    if (projected === contentJson) continue;
    const id = String(row['id']);
    if (archiveRawRow(db, 'messages', id, row, nowIso)) archived += 1;
    db.prepare('UPDATE messages SET content_json = ? WHERE id = ?').run(projected, id);
    let bodyText = '';
    try {
      const parsed = JSON.parse(projected) as { text?: unknown };
      if (typeof parsed.text === 'string') bodyText = parsed.text;
    } catch {
      bodyText = '';
    }
    if (bodyText) updateFts.run(bodyText, id);
    canonicalized += 1;
  }
  return { archived, canonicalized };
}

function canonicalizeEventLogRows(
  db: DatabaseSync,
  nowIso: string,
): { archived: number; canonicalized: number } {
  const rows = db
    .prepare("SELECT * FROM event_log WHERE event_type = 'message.created'")
    .all() as unknown as Record<string, unknown>[];
  let archived = 0;
  let canonicalized = 0;
  for (const row of rows) {
    const payloadJson = row['payload_json'];
    if (typeof payloadJson !== 'string') continue;
    let parsed: unknown;
    try {
      parsed = JSON.parse(payloadJson) as unknown;
    } catch {
      continue;
    }
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) continue;
    const projected = projectLegacyEventPayload(parsed as Record<string, unknown>);
    if (projected === parsed) continue;
    const nextJson = JSON.stringify(projected);
    if (nextJson === payloadJson) continue;
    const seq = row['seq'];
    if (typeof seq !== 'number' && typeof seq !== 'bigint') {
      throw new AiloraError('ERR_TX_INVARIANT', 'event_log row without numeric seq');
    }
    if (archiveRawRow(db, 'event_log', String(seq), row, nowIso)) archived += 1;
    db.prepare('UPDATE event_log SET payload_json = ? WHERE seq = ?').run(nextJson, seq);
    canonicalized += 1;
  }
  return { archived, canonicalized };
}

function canonicalizeBoardConfigs(
  db: DatabaseSync,
  nowIso: string,
): { archived: number; canonicalized: number } {
  if (!tableExists(db, 'boards')) return { archived: 0, canonicalized: 0 };
  const rows = db.prepare('SELECT * FROM boards').all() as unknown as BoardRowRecord[];
  let archived = 0;
  let canonicalized = 0;
  for (const row of rows) {
    if (typeof row.config_json !== 'string') continue;
    let parsed: unknown;
    try {
      parsed = JSON.parse(row.config_json) as unknown;
    } catch {
      continue;
    }
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) continue;
    const config = parsed as Record<string, unknown>;
    const hasSource = Object.prototype.hasOwnProperty.call(config, 'source_run_id');
    const hasKey = Object.prototype.hasOwnProperty.call(config, 'deliverable_key');
    if (!hasSource && !hasKey) continue;

    const configSource =
      typeof config['source_run_id'] === 'string' && config['source_run_id'].trim().length > 0
        ? config['source_run_id'].trim()
        : null;
    const configKey =
      typeof config['deliverable_key'] === 'string' && config['deliverable_key'].trim().length > 0
        ? config['deliverable_key'].trim()
        : null;

    const nextConfig = { ...config };
    delete nextConfig['source_run_id'];
    delete nextConfig['deliverable_key'];

    const resolvedSource = row.source_run_id ?? configSource;
    const resolvedKey =
      configKey && (!row.deliverable_key || row.deliverable_key === 'app')
        ? configKey
        : row.deliverable_key;

    if (archiveRawRow(db, 'boards', row.id, row as unknown as Record<string, unknown>, nowIso)) {
      archived += 1;
    }
    db.prepare(
      'UPDATE boards SET config_json = ?, source_run_id = ?, deliverable_key = ?, updated_at = ? WHERE id = ?',
    ).run(JSON.stringify(nextConfig), resolvedSource, resolvedKey, nowIso, row.id);
    canonicalized += 1;
  }
  return { archived, canonicalized };
}

function drainLegacyAttentionSignals(
  db: DatabaseSync,
  nowIso: string,
): { archived: number; drained: number } {
  if (!tableExists(db, 'router_signals')) return { archived: 0, drained: 0 };
  const rows = db
    .prepare(
      `SELECT * FROM router_signals
       WHERE signal_type = 'attention.run_completed' AND status IN ('pending', 'processing')`,
    )
    .all() as unknown as Record<string, unknown>[];
  let archived = 0;
  let drained = 0;
  for (const row of rows) {
    const id = String(row['id']);
    if (archiveRawRow(db, 'router_signals', id, row, nowIso)) archived += 1;
    db.prepare(
      "UPDATE router_signals SET status = 'done', processed_at = ?, updated_at = ? WHERE id = ?",
    ).run(nowIso, nowIso, id);
    drained += 1;
  }
  return { archived, drained };
}

/**
 * Verifies that every covered dataset is archived/backfilled and no pending legacy shape
 * remains. Throws fail-closed with the offending dataset/entity when anything is incomplete.
 */
export function verifyCompatCutoverData(db: DatabaseSync): void {
  const stage = readCompatStage(db);
  if (stage !== COMPAT_RELEASE_STAGE) {
    throw new AiloraError(
      'ERR_TX_INVARIANT',
      `Compat release stage mismatch: database is "${stage}", code is "${COMPAT_RELEASE_STAGE}"`,
    );
  }

  const legacyTable = legacyHandoffSourceTable(db);
  if (legacyTable) {
    const rows = db.prepare(`SELECT * FROM ${legacyTable}`).all() as unknown as Record<
      string,
      unknown
    >[];
    for (const row of rows) {
      const id = String(row['id']);
      const archive = db
        .prepare(
          "SELECT payload_json, sha256 FROM legacy_data_archive WHERE dataset = 'run_handoffs' AND entity_id = ?",
        )
        .get(id) as { payload_json: string; sha256: string } | undefined;
      if (!archive || archive.sha256 !== sha256Hex(archive.payload_json)) {
        throw new AiloraError(
          'ERR_TX_INVARIANT',
          `Legacy handoff row "${id}" is not archived (${legacyTable})`,
        );
      }
    }
  }

  const messageRows = db
    .prepare("SELECT id, content_json FROM messages WHERE role = 'ailora'")
    .all() as unknown as Array<{ id: string; content_json: string }>;
  for (const row of messageRows) {
    if (projectLegacyAiloraContentJson(row.content_json) !== row.content_json) {
      throw new AiloraError(
        'ERR_TX_INVARIANT',
        `Message "${row.id}" still has a legacy pre-projection content_json`,
      );
    }
  }

  const eventRows = db
    .prepare("SELECT seq, payload_json FROM event_log WHERE event_type = 'message.created'")
    .all() as unknown as Array<{ seq: number; payload_json: string }>;
  for (const row of eventRows) {
    let parsed: unknown;
    try {
      parsed = JSON.parse(row.payload_json) as unknown;
    } catch {
      continue;
    }
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) continue;
    const projected = projectLegacyEventPayload(parsed as Record<string, unknown>);
    if (projected !== parsed) {
      throw new AiloraError(
        'ERR_TX_INVARIANT',
        `Legacy message.created event "${row.seq}" is not canonicalized`,
      );
    }
  }

  const textTargets: Array<{
    table: string;
    columns: readonly string[];
    projector: (raw: string) => string;
  }> = [
    { table: 'runs', columns: ['summary_md'], projector: projectReplyText },
    {
      table: 'run_steps',
      columns: ['name', 'detail_md'],
      projector: (raw) => projectModelText(raw),
    },
    {
      table: 'run_plan_steps',
      columns: ['title', 'summary', 'acceptance_criterion'],
      projector: (raw) => projectModelText(raw),
    },
    { table: 'thread_summaries', columns: ['summary_md'], projector: projectReplyText },
    { table: 'watch_findings', columns: ['summary'], projector: (raw) => projectModelText(raw) },
  ];
  for (const target of textTargets) {
    if (!tableExists(db, target.table)) continue;
    const rows = db.prepare(`SELECT * FROM ${target.table}`).all() as unknown as Record<
      string,
      unknown
    >[];
    for (const row of rows) {
      for (const column of target.columns) {
        const value = row[column];
        if (typeof value !== 'string') continue;
        if (target.projector(value) !== value) {
          throw new AiloraError(
            'ERR_TX_INVARIANT',
            `${target.table}.${column} for "${String(row['id'])}" is not canonicalized`,
          );
        }
      }
    }
  }

  if (tableExists(db, 'boards')) {
    const boardRows = db.prepare('SELECT id, config_json FROM boards').all() as unknown as Array<{
      id: string;
      config_json: string;
    }>;
    for (const row of boardRows) {
      try {
        const parsed = JSON.parse(row.config_json) as unknown;
        if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) continue;
        const config = parsed as Record<string, unknown>;
        if (
          Object.prototype.hasOwnProperty.call(config, 'source_run_id') ||
          Object.prototype.hasOwnProperty.call(config, 'deliverable_key')
        ) {
          throw new AiloraError(
            'ERR_TX_INVARIANT',
            `Board "${row.id}" config_json still duplicates source_run_id/deliverable_key`,
          );
        }
      } catch (err) {
        if (err instanceof AiloraError) throw err;
      }
    }
  }

  if (tableExists(db, 'router_signals')) {
    const pending = db
      .prepare(
        `SELECT id FROM router_signals
         WHERE signal_type = 'attention.run_completed' AND status IN ('pending', 'processing')
         LIMIT 1`,
      )
      .get() as { id: string } | undefined;
    if (pending) {
      throw new AiloraError(
        'ERR_TX_INVARIANT',
        `Legacy attention.run_completed signal "${pending.id}" is still pending`,
      );
    }
  }
}

/**
 * Day-0 full reset helper: clears every handoff/archive table (including the frozen legacy
 * table) and resets the singleton cutover marker to the checked-out release stage.
 */
export function resetCompatCutoverState(db: DatabaseSync, nowIso = new Date().toISOString()): void {
  for (const table of [
    'subagent_handoffs',
    'legacy_data_archive',
    'run_handoffs',
    'legacy_run_handoffs_archive',
  ]) {
    if (tableExists(db, table)) {
      db.exec(`DELETE FROM ${table}`);
    }
  }
  if (tableExists(db, 'compat_cutover')) {
    db.prepare(
      `UPDATE compat_cutover
       SET stage = ?, legacy_backfill_completed_at = ?, archive_completed_at = ?,
           verified_at = ?, updated_at = ?
       WHERE id = 1`,
    ).run(COMPAT_RELEASE_STAGE, nowIso, nowIso, nowIso, nowIso);
  }
}

export function getCompatCutoverStatus(db: DatabaseSync): CompatCutoverStatus {
  readCompatStage(db);
  const row = db.prepare('SELECT * FROM compat_cutover WHERE id = 1').get() as {
    stage: CompatReleaseStage;
    legacy_backfill_completed_at: string | null;
    archive_completed_at: string | null;
    verified_at: string | null;
    updated_at: string | null;
  };
  const archiveRows = (
    db.prepare('SELECT COUNT(*) AS cnt FROM legacy_data_archive').get() as { cnt: number }
  ).cnt;
  const pendingLegacySignals = tableExists(db, 'router_signals')
    ? (
        db
          .prepare(
            `SELECT COUNT(*) AS cnt FROM router_signals
             WHERE signal_type = 'attention.run_completed' AND status IN ('pending', 'processing')`,
          )
          .get() as { cnt: number }
      ).cnt
    : 0;
  const legacyTable = legacyHandoffSourceTable(db);
  const legacyHandoffRows = legacyTable
    ? (db.prepare(`SELECT COUNT(*) AS cnt FROM ${legacyTable}`).get() as { cnt: number }).cnt
    : 0;
  return {
    stage: row.stage,
    legacyBackfillCompletedAt: row.legacy_backfill_completed_at,
    archiveCompletedAt: row.archive_completed_at,
    verifiedAt: row.verified_at,
    updatedAt: row.updated_at,
    archiveRows,
    pendingLegacySignals,
    legacyHandoffRows,
  };
}

/**
 * Idempotent startup/CLI cutover: archives raw legacy rows, canonicalizes covered data,
 * verifies completeness, and records timestamps. Fail-closed on any invariant error.
 */
export function runCompatCutover(
  db: DatabaseSync,
  options: { readonly nowIso?: string | undefined } = {},
): CompatCutoverResult {
  const nowIso = options.nowIso ?? new Date().toISOString();
  const stage = readCompatStage(db);
  if (stage !== COMPAT_RELEASE_STAGE) {
    throw new AiloraError(
      'ERR_TX_INVARIANT',
      `Compat release stage mismatch: database is "${stage}", code is "${COMPAT_RELEASE_STAGE}"`,
    );
  }

  let archived = 0;
  let canonicalized = 0;
  let drainedSignals = 0;
  let legacyHandoffRows = 0;

  withImmediateTx(db, () => {
    // 1. Archive raw legacy handoff rows verbatim; never synthesize a SubagentHandoff.
    const legacyTable = legacyHandoffSourceTable(db);
    if (legacyTable) {
      const rows = db.prepare(`SELECT * FROM ${legacyTable}`).all() as unknown as Array<
        Record<string, unknown> & LegacyHandoffRowRecord
      >;
      legacyHandoffRows = rows.length;
      for (const row of rows) {
        if (archiveRawRow(db, 'run_handoffs', row.id, row, nowIso)) archived += 1;
      }
    }

    // 2. Canonicalize covered persisted text/message/event/board shapes.
    const messages = canonicalizeMessageRows(db, nowIso);
    archived += messages.archived;
    canonicalized += messages.canonicalized;

    const events = canonicalizeEventLogRows(db, nowIso);
    archived += events.archived;
    canonicalized += events.canonicalized;

    for (const target of [
      { table: 'runs', columns: ['summary_md'], projector: projectReplyText },
      {
        table: 'run_steps',
        columns: ['name', 'detail_md'],
        projector: (raw: string) => projectModelText(raw),
      },
      {
        table: 'run_plan_steps',
        columns: ['title', 'summary', 'acceptance_criterion'],
        projector: (raw: string) => projectModelText(raw),
      },
      { table: 'thread_summaries', columns: ['summary_md'], projector: projectReplyText },
      {
        table: 'watch_findings',
        columns: ['summary'],
        projector: (raw: string) => projectModelText(raw),
      },
    ] as const) {
      const result = canonicalizeRowTextColumns(db, {
        table: target.table,
        columns: target.columns,
        projector: target.projector,
        nowIso,
      });
      archived += result.archived;
      canonicalized += result.canonicalized;
    }

    const boards = canonicalizeBoardConfigs(db, nowIso);
    archived += boards.archived;
    canonicalized += boards.canonicalized;

    // 3. Drain pending legacy completion signals after archiving their raw rows.
    const signals = drainLegacyAttentionSignals(db, nowIso);
    archived += signals.archived;
    drainedSignals += signals.drained;

    db.prepare(
      `UPDATE compat_cutover
       SET legacy_backfill_completed_at = COALESCE(legacy_backfill_completed_at, ?),
           archive_completed_at = COALESCE(archive_completed_at, ?),
           updated_at = ?
       WHERE id = 1`,
    ).run(nowIso, nowIso, nowIso);

    verifyCompatCutoverData(db);

    db.prepare(
      `UPDATE compat_cutover
       SET verified_at = ?, updated_at = ?
       WHERE id = 1`,
    ).run(nowIso, nowIso);
  });

  return {
    status: getCompatCutoverStatus(db),
    archived,
    canonicalized,
    drainedSignals,
    legacyHandoffRows,
  };
}

import type { DatabaseSync } from 'node:sqlite';
import { projectModelText } from '../llm/index.js';
import type { HandoffDeliveryStatus, HandoffEnvelope } from './handoff.js';

/**
 * ADR-0043 release-N read-only adapter for legacy `run_handoffs` rows.
 *
 * It never mutates the legacy table and never fabricates a structured SubagentHandoff for a
 * row that predates the structured protocol. Release N+1 archives the raw rows and deletes this
 * adapter together with all reads of the frozen legacy columns.
 */
interface LegacyRunHandoffRow {
  readonly id: string;
  readonly run_id: string;
  readonly parent_run_id: string | null;
  readonly thread_id: string;
  readonly goal: string;
  readonly status: string;
  readonly summary_md: string;
  readonly content_hash: string;
  readonly acceptance: 'passed' | 'failed' | 'unknown';
  readonly freshness_json: string;
  readonly suggested_delivery: 'inline' | 'digest' | 'archive' | 'silent';
  readonly decision: 'pending' | 'send' | 'skip' | 'nothing_to_do';
  readonly delivery_status: HandoffDeliveryStatus;
  readonly decided_at: string | null;
  readonly delivered_at: string | null;
  readonly created_at: string;
  readonly updated_at: string;
}

function mapLegacyRow(row: LegacyRunHandoffRow): HandoffEnvelope {
  const title = projectModelText(row.goal ?? '').trim() || row.run_id;
  return {
    id: row.id,
    run_id: row.run_id,
    parent_run_id: row.parent_run_id,
    thread_id: row.thread_id,
    title,
    status: row.status,
    presentation_text: projectModelText(row.summary_md ?? '').trim(),
    content_hash: row.content_hash,
    acceptance:
      row.acceptance === 'passed' || row.acceptance === 'failed' ? row.acceptance : 'unknown',
    freshness_json: row.freshness_json,
    suggested_delivery: row.suggested_delivery,
    decision: row.decision,
    delivery_status: row.delivery_status,
    decided_at: row.decided_at,
    delivered_at: row.delivered_at,
    structured: null,
    legacy: true,
    created_at: row.created_at,
    updated_at: row.updated_at,
  };
}

function legacyTableAvailable(db: DatabaseSync): boolean {
  const row = db
    .prepare("SELECT 1 AS found FROM sqlite_master WHERE type = 'table' AND name = 'run_handoffs'")
    .get() as { found: number } | undefined;
  return Boolean(row);
}

export function readLegacyHandoffByRun(db: DatabaseSync, runId: string): HandoffEnvelope | null {
  if (!legacyTableAvailable(db)) return null;
  const row = db.prepare('SELECT * FROM run_handoffs WHERE run_id = ?').get(runId) as
    LegacyRunHandoffRow | undefined;
  return row ? mapLegacyRow(row) : null;
}

export function readLegacyHandoffById(db: DatabaseSync, id: string): HandoffEnvelope | null {
  if (!legacyTableAvailable(db)) return null;
  const row = db.prepare('SELECT * FROM run_handoffs WHERE id = ?').get(id) as
    LegacyRunHandoffRow | undefined;
  return row ? mapLegacyRow(row) : null;
}

export function listLegacyHandoffsForThread(
  db: DatabaseSync,
  threadId: string,
  limit = 50,
): readonly HandoffEnvelope[] {
  if (!legacyTableAvailable(db)) return [];
  const rows = db
    .prepare(
      'SELECT * FROM run_handoffs WHERE thread_id = ? AND parent_run_id IS NULL ORDER BY created_at DESC LIMIT ?',
    )
    .all(threadId, limit) as unknown as LegacyRunHandoffRow[];
  return rows.map(mapLegacyRow);
}

export function listLegacyHandoffsForRuns(
  db: DatabaseSync,
  runIds: readonly string[],
): readonly HandoffEnvelope[] {
  if (runIds.length === 0 || !legacyTableAvailable(db)) return [];
  const placeholders = runIds.map(() => '?').join(',');
  const rows = db
    .prepare(
      `SELECT * FROM run_handoffs WHERE run_id IN (${placeholders}) ORDER BY created_at DESC`,
    )
    .all(...runIds) as unknown as LegacyRunHandoffRow[];
  return rows.map(mapLegacyRow);
}

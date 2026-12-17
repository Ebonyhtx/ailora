import { randomUUID } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import type { RouteDecision } from '@ailora/protocol';
import { appendEventLog, withImmediateTxIfNeeded } from './tx.js';

export type BriefRevisionCause = 'initial' | 'steer' | 'override';

export interface BriefRevisionRow {
  readonly id: string;
  readonly run_id: string;
  readonly version: number;
  readonly brief_json: string;
  readonly acceptance_criteria_json: string;
  readonly verification_route: string;
  readonly route_rule_id: string | null;
  readonly route_artifact_kind: string | null;
  readonly route_criterion_check_ids_json: string;
  readonly route_reason_codes_json: string;
  readonly route_mapping_version: string | null;
  readonly route_human_checkpoint_required: number;
  readonly route_human_checkpoint_reasons_json: string;
  readonly cause: BriefRevisionCause;
  readonly created_by: string;
  readonly created_at: string;
  readonly acked_at: string | null;
  readonly ack_note: string | null;
}

export interface InsertBriefRevisionInput {
  readonly db: DatabaseSync;
  readonly runId: string;
  readonly version: number;
  readonly briefJson: string;
  readonly acceptanceCriteria: readonly string[];
  readonly routeDecision: RouteDecision;
  readonly cause: BriefRevisionCause;
  readonly createdBy: string;
  readonly createdAt: string;
  readonly ackedAt?: string | null | undefined;
  readonly ackNote?: string | null | undefined;
}

export interface BriefRevisionAckState {
  readonly version: number;
  readonly ack_note: string;
  readonly acked_at: string;
}

export interface BriefRevisionStatus {
  readonly latest_version: number;
  readonly acked_version: number;
  readonly pending: boolean;
  readonly latest_revision: BriefRevisionRow | null;
}

const BRIEF_ACK_CONTEXT_KEY = 'brief_version_acked';

export function insertBriefRevisionRow(input: InsertBriefRevisionInput): BriefRevisionRow {
  const id = `rbr_${randomUUID()}`;
  const decision = input.routeDecision;
  withImmediateTxIfNeeded(input.db, () => {
    input.db
      .prepare(
        `INSERT INTO run_brief_revisions (
           id, run_id, version, brief_json, acceptance_criteria_json, verification_route,
           route_rule_id, route_artifact_kind, route_criterion_check_ids_json,
           route_reason_codes_json, route_mapping_version, route_human_checkpoint_required,
           route_human_checkpoint_reasons_json, cause, created_by, created_at, acked_at, ack_note
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        id,
        input.runId,
        input.version,
        input.briefJson,
        JSON.stringify(input.acceptanceCriteria),
        decision.route,
        decision.matched_rule_id,
        decision.artifact_kind ?? null,
        JSON.stringify(decision.criterion_check_ids),
        JSON.stringify(decision.reason_codes),
        decision.mapping_version,
        decision.human_checkpoint_required ? 1 : 0,
        JSON.stringify(decision.human_checkpoint_reasons),
        input.cause,
        input.createdBy,
        input.createdAt,
        input.ackedAt ?? null,
        input.ackNote ?? null,
      );
  });
  return getBriefRevision(input.db, input.runId, input.version)!;
}

export function getBriefRevision(
  db: DatabaseSync,
  runId: string,
  version: number,
): BriefRevisionRow | null {
  const row = db
    .prepare('SELECT * FROM run_brief_revisions WHERE run_id = ? AND version = ?')
    .get(runId, version) as BriefRevisionRow | undefined;
  return row ?? null;
}

export function getLatestBriefRevision(db: DatabaseSync, runId: string): BriefRevisionRow | null {
  const row = db
    .prepare('SELECT * FROM run_brief_revisions WHERE run_id = ? ORDER BY version DESC LIMIT 1')
    .get(runId) as BriefRevisionRow | undefined;
  return row ?? null;
}

export function listBriefRevisions(
  db: DatabaseSync,
  runId: string,
  limit = 50,
): BriefRevisionRow[] {
  const safeLimit = Math.max(1, Math.min(200, Math.floor(limit)));
  return db
    .prepare('SELECT * FROM run_brief_revisions WHERE run_id = ? ORDER BY version DESC LIMIT ?')
    .all(runId, safeLimit) as unknown as BriefRevisionRow[];
}

export function getRunBriefVersion(db: DatabaseSync, runId: string): number {
  const row = db.prepare('SELECT brief_version FROM runs WHERE id = ?').get(runId) as
    { brief_version?: unknown } | undefined;
  const value = Number(row?.brief_version ?? 1);
  return Number.isFinite(value) && value >= 1 ? Math.floor(value) : 1;
}

export function parseAcceptanceCriteriaJson(raw: string | null | undefined): string[] {
  if (!raw) return [];
  try {
    const parsed = JSON.parse(raw) as unknown;
    if (!Array.isArray(parsed)) return [];
    return parsed
      .map((item) => (typeof item === 'string' ? item.trim() : String(item ?? '').trim()))
      .filter((item) => item.length > 0);
  } catch {
    return [];
  }
}

export function getLatestAcceptanceCriteria(db: DatabaseSync, runId: string): string[] {
  const row = db.prepare('SELECT acceptance_criteria_json FROM runs WHERE id = ?').get(runId) as
    { acceptance_criteria_json?: string | null } | undefined;
  return parseAcceptanceCriteriaJson(row?.acceptance_criteria_json);
}

export function readBriefAckState(db: DatabaseSync, runId: string): BriefRevisionAckState | null {
  const row = db
    .prepare('SELECT value_json FROM run_context WHERE run_id = ? AND key = ?')
    .get(runId, BRIEF_ACK_CONTEXT_KEY) as { value_json: string } | undefined;
  if (!row) return null;
  try {
    const parsed = JSON.parse(row.value_json) as unknown;
    if (typeof parsed === 'number') {
      const version = Math.floor(parsed);
      if (Number.isFinite(version) && version >= 1) {
        return { version, ack_note: '', acked_at: '' };
      }
      return null;
    }
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return null;
    const obj = parsed as Record<string, unknown>;
    const rawVersion = obj['brief_version_acked'] ?? obj['version'];
    const version = Math.floor(Number(rawVersion ?? 0));
    if (!Number.isFinite(version) || version < 1) return null;
    return {
      version,
      ack_note: typeof obj['ack_note'] === 'string' ? obj['ack_note'] : '',
      acked_at: typeof obj['acked_at'] === 'string' ? obj['acked_at'] : '',
    };
  } catch {
    return null;
  }
}

export function getBriefRevisionStatus(db: DatabaseSync, runId: string): BriefRevisionStatus {
  const latestRevision = getLatestBriefRevision(db, runId);
  const runVersion = getRunBriefVersion(db, runId);
  const latestVersion = Math.max(runVersion, latestRevision?.version ?? 1);
  const ackedVersion = readBriefAckState(db, runId)?.version ?? 0;
  return {
    latest_version: latestVersion,
    acked_version: ackedVersion,
    pending: latestVersion > ackedVersion,
    latest_revision: latestRevision,
  };
}

export function ackBriefRevision(params: {
  readonly db: DatabaseSync;
  readonly runId: string;
  readonly version: number;
  readonly note: string;
  readonly nowIso?: string | undefined;
}): void {
  const nowIso = params.nowIso ?? new Date().toISOString();
  const note = params.note.slice(0, 400);
  withImmediateTxIfNeeded(params.db, () => {
    params.db
      .prepare(
        `UPDATE run_brief_revisions
         SET acked_at = COALESCE(acked_at, ?), ack_note = ?
         WHERE run_id = ? AND version = ?`,
      )
      .run(nowIso, note, params.runId, params.version);
    params.db
      .prepare(
        `INSERT INTO run_context (run_id, key, value_json, updated_at)
         VALUES (?, ?, ?, ?)
         ON CONFLICT(run_id, key) DO UPDATE SET value_json = excluded.value_json, updated_at = excluded.updated_at`,
      )
      .run(
        params.runId,
        BRIEF_ACK_CONTEXT_KEY,
        JSON.stringify({
          brief_version_acked: params.version,
          ack_note: note,
          acked_at: nowIso,
        }),
        nowIso,
      );
    appendEventLog(params.db, {
      eventType: 'brief.acked',
      entityType: 'run',
      entityId: params.runId,
      payload: {
        run_id: params.runId,
        brief_version: params.version,
        ack_note: note,
      },
      createdAt: nowIso,
    });
    appendEventLog(params.db, {
      eventType: 'run.updated',
      entityType: 'run',
      entityId: params.runId,
      payload: {
        run_id: params.runId,
        phase: 'brief_acked',
        brief_version: params.version,
      },
      createdAt: nowIso,
    });
  });
}

function safeJsonObject(raw: string | null | undefined): Record<string, unknown> {
  if (!raw) return {};
  try {
    const parsed = JSON.parse(raw) as unknown;
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
      return parsed as Record<string, unknown>;
    }
  } catch {
    // malformed revision snapshot is ignored in the prompt formatter
  }
  return {};
}

export function formatBriefRevisionPrompt(revision: BriefRevisionRow): string {
  const brief = safeJsonObject(revision.brief_json);
  const criteria = parseAcceptanceCriteriaJson(revision.acceptance_criteria_json);
  const humanCriteria = Array.isArray(brief['human_judgment_criteria'])
    ? (brief['human_judgment_criteria'] as unknown[])
        .map((item) => String(item ?? '').trim())
        .filter(Boolean)
        .slice(0, 12)
    : [];
  const humanCheckpoints = Array.isArray(brief['human_checkpoints'])
    ? (brief['human_checkpoints'] as unknown[])
        .filter(
          (item): item is Record<string, unknown> =>
            Boolean(item) && typeof item === 'object' && !Array.isArray(item),
        )
        .slice(0, 8)
    : [];
  const lines: string[] = [
    `<brief_revision version="${revision.version}">`,
    `任务要求已更新到第 ${revision.version} 版。请以本版本的验收标准、人工判断要求与交付方式为准继续执行，不要沿用旧版本标准。`,
  ];
  if (criteria.length > 0) {
    lines.push('验收标准：');
    for (const [index, criterion] of criteria.slice(0, 24).entries()) {
      lines.push(`${index + 1}. ${criterion.slice(0, 500)}`);
    }
  } else {
    lines.push('验收标准：无额外自由文本验收标准（以结构化检查与人工检查点为准）。');
  }
  if (humanCriteria.length > 0) {
    lines.push('人工判断标准（需要用户本人判断，不要由自动检查代替）：');
    for (const criterion of humanCriteria) {
      lines.push(`- ${criterion.slice(0, 500)}`);
    }
  }
  if (humanCheckpoints.length > 0) {
    lines.push('人工检查点：');
    for (const cp of humanCheckpoints) {
      const id = String(cp['id'] ?? '').slice(0, 80);
      const title = String(cp['title'] ?? '').slice(0, 160);
      const kind = String(cp['kind'] ?? 'custom').slice(0, 40);
      const required = cp['required'] === false ? '可选' : '必须';
      if (id || title) lines.push(`- ${required} ${id}${title ? `：${title}` : ''} (${kind})`);
    }
  }
  const flags = brief['flags'];
  if (flags && typeof flags === 'object' && !Array.isArray(flags)) {
    const enabled = Object.entries(flags as Record<string, unknown>)
      .filter(([, value]) => value === true)
      .map(([key]) => key)
      .slice(0, 12);
    if (enabled.length > 0) {
      lines.push(`结构化约束标记：${enabled.join(', ')}`);
    }
  }
  if (brief['external_commitment'] === true) {
    lines.push('外部承诺：true（对外发送、付款或持久提交仍需按审批流程处理）。');
  }
  lines.push(
    `当前交付路由：${revision.verification_route}${revision.route_rule_id ? ` (${revision.route_rule_id})` : ''}`,
  );
  lines.push('请立即按新版本要求核对当前产出，必要时调整或补齐，然后继续完成任务。');
  lines.push('</brief_revision>');
  return lines.join('\n').slice(0, 9000);
}

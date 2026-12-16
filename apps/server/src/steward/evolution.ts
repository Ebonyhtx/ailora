import { randomUUID } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import { appendAuditLog, appendEventLog, withImmediateTx } from '../db/index.js';
import { projectModelText } from '../llm/index.js';

export type EvolutionProposalType = 'prompt_patch' | 'sop' | 'skill' | 'memory_merge';
export type EvolutionStatus =
  'proposed' | 'evaluating' | 'canary' | 'active' | 'rejected' | 'rolled_back';

export interface EvolutionProposalRow {
  readonly id: string;
  readonly proposal_type: EvolutionProposalType;
  readonly target: string;
  readonly summary: string;
  readonly proposal_json: string;
  readonly status: EvolutionStatus;
  readonly metrics_json: string;
  readonly rollback_json: string | null;
  readonly created_at: string;
  readonly updated_at: string;
}

/**
 * Controlled Evolution Steward (`ADR-0022`): observes acceptance failures/repeated tool
 * errors, proposes changes, evaluates them deterministically, and can roll them back.
 * It never edits kernel, approval, vault, auth, or audit code; high-risk changes only
 * become proposals for explicit user approval.
 */
export class EvolutionSteward {
  constructor(private readonly db: DatabaseSync) {}

  scanFailures(nowIso = new Date().toISOString()): readonly EvolutionProposalRow[] {
    const failedRuns = this.db
      .prepare(
        `SELECT id, title, acceptance_status, summary_md FROM runs
         WHERE status = 'failed' AND updated_at >= ? ORDER BY updated_at DESC LIMIT 10`,
      )
      .all(new Date(Date.parse(nowIso) - 7 * 24 * 60 * 60 * 1000).toISOString()) as Array<{
      id: string;
      title: string;
      acceptance_status: string;
      summary_md: string | null;
    }>;
    const created: EvolutionProposalRow[] = [];
    for (const run of failedRuns) {
      const target = `run_failure:${run.id}`;
      const existing = this.db
        .prepare(
          "SELECT id FROM evolution_proposals WHERE proposal_type = 'prompt_patch' AND target = ? LIMIT 1",
        )
        .get(target) as { id: string } | undefined;
      if (existing) continue;
      const row = this.createProposal({
        proposalType: 'prompt_patch',
        target,
        summary: `任务「${run.title}」失败（${run.acceptance_status}），建议复盘后补一条执行约束`,
        proposal: {
          kind: 'review_failure',
          run_id: run.id,
          failure_summary: projectModelText(run.summary_md ?? '', {
            stripXmlTags: true,
          }).slice(0, 500),
          suggested_change: '补充失败原因与验证步骤，等待评估后决定是否进入 canary。',
          requires_user_approval: true,
        },
        nowIso,
      });
      created.push(row);
    }
    const repeatedErrors = this.db
      .prepare(
        `SELECT tool_name, COUNT(*) AS cnt FROM run_steps
         WHERE status = 'failed' AND tool_name IS NOT NULL AND started_at >= ?
         GROUP BY tool_name HAVING COUNT(*) >= 3 LIMIT 5`,
      )
      .all(new Date(Date.parse(nowIso) - 7 * 24 * 60 * 60 * 1000).toISOString()) as Array<{
      tool_name: string;
      cnt: number;
    }>;
    for (const err of repeatedErrors) {
      const target = `tool_error:${err.tool_name}`;
      const existing = this.db
        .prepare('SELECT id FROM evolution_proposals WHERE target = ? LIMIT 1')
        .get(target) as { id: string } | undefined;
      if (existing) continue;
      created.push(
        this.createProposal({
          proposalType: 'prompt_patch',
          target,
          summary: `工具 ${err.tool_name} 近期重复失败 ${err.cnt} 次`,
          proposal: { kind: 'tool_reliability', tool: err.tool_name, failures: err.cnt },
          nowIso,
        }),
      );
    }
    return created;
  }

  createProposal(input: {
    readonly proposalType: EvolutionProposalType;
    readonly target: string;
    readonly summary: string;
    readonly proposal: Record<string, unknown>;
    readonly nowIso?: string | undefined;
  }): EvolutionProposalRow {
    const nowIso = input.nowIso ?? new Date().toISOString();
    const id = `evo_${randomUUID()}`;
    withImmediateTx(this.db, () => {
      this.db
        .prepare(
          `INSERT INTO evolution_proposals (
             id, proposal_type, target, summary, proposal_json, status, created_at, updated_at
           ) VALUES (?, ?, ?, ?, ?, 'proposed', ?, ?)`,
        )
        .run(
          id,
          input.proposalType,
          input.target,
          input.summary,
          JSON.stringify(input.proposal),
          nowIso,
          nowIso,
        );
      appendAuditLog(this.db, {
        actor: 'system:evolution',
        plane: 'steward',
        action: 'evolution.proposed',
        targetRef: id,
        metadata: { proposal_type: input.proposalType, target: input.target },
        timestamp: nowIso,
      });
    });
    const row = this.db.prepare('SELECT * FROM evolution_proposals WHERE id = ?').get(id) as
      EvolutionProposalRow | undefined;
    if (!row) throw new Error('Missing evolution proposal after insert');
    return row;
  }

  list(): readonly EvolutionProposalRow[] {
    return this.db
      .prepare('SELECT * FROM evolution_proposals ORDER BY created_at DESC LIMIT 100')
      .all() as unknown as EvolutionProposalRow[];
  }

  evaluate(
    proposalId: string,
    metrics: Record<string, number | string | boolean>,
    nowIso = new Date().toISOString(),
  ): EvolutionProposalRow {
    const row = this.get(proposalId);
    if (!row) throw new Error(`Unknown evolution proposal "${proposalId}"`);
    const passed = metrics['passed'] !== false && Number(metrics['score'] ?? 1) >= 0.5;
    const nextStatus: EvolutionStatus = passed ? 'canary' : 'rejected';
    return this.update(row, nextStatus, metrics, nowIso);
  }

  /** Activates a canary proposal after deterministic evaluation passed. Low risk only. */
  activateCanary(
    proposalId: string,
    options: { readonly lowRisk?: boolean | undefined; readonly nowIso?: string | undefined } = {},
  ): EvolutionProposalRow {
    const row = this.get(proposalId);
    if (!row) throw new Error(`Unknown evolution proposal "${proposalId}"`);
    if (row.status !== 'canary') {
      throw new Error('Only evaluated canary proposals can be activated');
    }
    const proposal = JSON.parse(row.proposal_json) as { requires_user_approval?: boolean };
    if (proposal.requires_user_approval === true || options.lowRisk === false) {
      throw new Error('This proposal requires explicit user approval before activation');
    }
    const nowIso = options.nowIso ?? new Date().toISOString();
    const rollback = JSON.stringify({ previous_status: 'canary', activated_at: nowIso });
    return this.update(
      row,
      'active',
      JSON.parse(row.metrics_json) as Record<string, unknown>,
      nowIso,
      rollback,
    );
  }

  rollback(proposalId: string, nowIso = new Date().toISOString()): EvolutionProposalRow {
    const row = this.get(proposalId);
    if (!row) throw new Error(`Unknown evolution proposal "${proposalId}"`);
    if (row.status !== 'active' && row.status !== 'canary') {
      throw new Error('Only active/canary proposals can be rolled back');
    }
    return this.update(
      row,
      'rolled_back',
      JSON.parse(row.metrics_json) as Record<string, unknown>,
      nowIso,
      row.rollback_json,
    );
  }

  private get(proposalId: string): EvolutionProposalRow | null {
    const row = this.db
      .prepare('SELECT * FROM evolution_proposals WHERE id = ?')
      .get(proposalId) as EvolutionProposalRow | undefined;
    return row ?? null;
  }

  private update(
    row: EvolutionProposalRow,
    status: EvolutionStatus,
    metrics: Record<string, unknown>,
    nowIso: string,
    rollbackJson: string | null = row.rollback_json,
  ): EvolutionProposalRow {
    withImmediateTx(this.db, () => {
      this.db
        .prepare(
          `UPDATE evolution_proposals
           SET status = ?, metrics_json = ?, rollback_json = ?, updated_at = ? WHERE id = ?`,
        )
        .run(status, JSON.stringify(metrics), rollbackJson, nowIso, row.id);
      appendEventLog(this.db, {
        eventType: 'evolution.updated',
        entityType: 'evolution_proposal',
        entityId: row.id,
        payload: { id: row.id, status },
        createdAt: nowIso,
      });
      appendAuditLog(this.db, {
        actor: 'system:evolution',
        plane: 'steward',
        action: `evolution.${status}`,
        targetRef: row.id,
        metadata: { proposal_type: row.proposal_type, target: row.target },
        timestamp: nowIso,
      });
    });
    const updated = this.get(row.id);
    if (!updated) throw new Error('Missing evolution proposal after update');
    return updated;
  }
}

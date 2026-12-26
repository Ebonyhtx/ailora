import { existsSync, readFileSync, statSync } from 'node:fs';
import type { DatabaseSync } from 'node:sqlite';
import { AiloraError } from '@ailora/protocol';
import { resolveSafeDataPath } from '../../config/workspace-fs.js';
import {
  commitGoalChanges,
  validateGoalWorkspacePath,
  type CommitGoalChangesResult,
} from '../../db/index.js';
import { finalSummaryForCommit } from './resume-helpers.js';

export interface GoalCommitAttentionCandidate {
  readonly kind: 'run_alert';
  readonly refId: string;
  readonly title: string;
  readonly urgency: number;
  readonly actionability: number;
  readonly requiresExplicitApproval?: boolean | undefined;
  readonly dedupeKey?: string | null | undefined;
  readonly nowIso?: string | undefined;
}

export interface GoalCommitAttentionGate {
  evaluateAndEnqueue(input: GoalCommitAttentionCandidate): { readonly id: string };
}

export interface GoalRunAutoCommitResult {
  readonly attempted: boolean;
  readonly result: CommitGoalChangesResult | null;
  readonly conflict_attention_id?: string | undefined;
  readonly error_code?: string | undefined;
  readonly error?: string | undefined;
}

/**
 * Runtime auto-commit for an accepted (`verified_pass`) Goal-bound worker run. Returns the
 * CAS result instead of discarding it: conflicts write nothing, preserve the structured diff
 * events, and surface a user-visible Goal attention item so the user can review/retry.
 */
export function commitGoalRunArtifacts(input: {
  readonly db: DatabaseSync;
  readonly dataDir: string;
  readonly goalId: string;
  readonly baseRev: number;
  readonly runId: string;
  readonly artifacts: readonly { readonly path?: string | undefined }[];
  readonly summary?: string | null | undefined;
  readonly nowIso?: string | undefined;
  readonly attentionGate?: GoalCommitAttentionGate | undefined;
}): GoalRunAutoCommitResult {
  const uploadChanges: Array<{ path: string; op: 'write'; content: Buffer }> = [];
  for (const artifact of input.artifacts) {
    if (!artifact.path) continue;
    let rel = artifact.path.replace(/\\/g, '/').replace(/^\/+/, '');
    if (rel.startsWith(`tasks/${input.runId}/`)) rel = rel.slice(`tasks/${input.runId}/`.length);
    if (!rel || rel.startsWith('goal-workspace/')) continue;
    try {
      validateGoalWorkspacePath(rel);
      const safe = resolveSafeDataPath(input.dataDir, `tasks/${input.runId}/${rel}`);
      if (!existsSync(safe.absPath) || !statSync(safe.absPath).isFile()) continue;
      uploadChanges.push({ path: rel, op: 'write', content: readFileSync(safe.absPath) });
    } catch {
      // Ignore unsafe/non-workspace artifact paths; they were never valid deliverables.
    }
  }
  if (uploadChanges.length === 0) return { attempted: false, result: null };
  const nowIso = input.nowIso ?? new Date().toISOString();
  const raiseAttention = (title: string, dedupeKey: string): string | undefined => {
    if (!input.attentionGate) return undefined;
    try {
      const attention = input.attentionGate.evaluateAndEnqueue({
        kind: 'run_alert',
        refId: input.runId,
        title,
        urgency: 0.8,
        actionability: 0.8,
        requiresExplicitApproval: true,
        dedupeKey,
        nowIso,
      });
      return attention.id;
    } catch {
      return undefined;
    }
  };
  let result: CommitGoalChangesResult;
  try {
    result = commitGoalChanges(input.db, input.dataDir, {
      goalId: input.goalId,
      baseRev: input.baseRev,
      changes: uploadChanges,
      messageMd: finalSummaryForCommit(input.summary),
      runId: input.runId,
      actor: 'system:acceptance',
    });
  } catch (err) {
    // Auto-commit is best-effort after a verified delivery: filesystem/SQLite failures must
    // surface as a Goal attention item instead of throwing and marking the completed Run failed.
    const errorCode = err instanceof AiloraError ? err.code : 'ERR_INTERNAL';
    const errorMessage =
      err instanceof AiloraError ? err.message : 'Goal workspace automatic commit failed';
    const conflictAttentionId = raiseAttention(
      '目标文件没有自动保存：写入被保护策略拒绝，请在文件区查看后重试',
      `goal_commit_error:${input.goalId}:${input.runId}`,
    );
    return {
      attempted: true,
      result: null,
      ...(conflictAttentionId ? { conflict_attention_id: conflictAttentionId } : {}),
      error_code: errorCode,
      error: errorMessage,
    };
  }
  if (!result.ok) {
    const conflictAttentionId = raiseAttention(
      '目标文件保存遇到冲突：本次结果没有自动写入，请在文件区查看差异后重新应用',
      `goal_commit_conflict:${input.goalId}:${input.runId}`,
    );
    return {
      attempted: true,
      result,
      ...(conflictAttentionId ? { conflict_attention_id: conflictAttentionId } : {}),
    };
  }
  return { attempted: true, result };
}

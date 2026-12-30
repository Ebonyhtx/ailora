import { createHash } from 'node:crypto';
import { existsSync, lstatSync, readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import { AiloraError, type SubagentRole } from '@ailora/protocol';
import { guessMimeType, resolveSafeDataPath } from '../config/workspace-fs.js';
import { getLatestAcceptanceCriteria } from '../db/index.js';
import { projectModelText } from '../llm/projection.js';
import type {
  WorkerApprovalRequest,
  WorkerDeliverable,
  WorkerExecutionContext,
  WorkerRunResult,
  WorkerTaskSpec,
} from './adapter.js';
import {
  findDeclaredWorkspaceChecks,
  persistAcceptanceResult,
  runWorkspaceChecks,
  type AcceptanceResultRecord,
} from './acceptance.js';
import { resolveWorkerFile, type WorkerToolsSessionState } from './builtin-tools.js';
import { isInternalDeliverablePath } from './deliverable-filter.js';
import { saveLoopState } from './run-state.js';
import { recordCheckpointRow, recordWorkerStepRow } from './worker-step-journal.js';

const MAX_WORKSPACE_FINGERPRINT_ENTRIES = 4_000;

/**
 * Computes a deterministic, bounded filesystem fingerprint of a worker task workspace
 * (relative path + type + size + mtime) excluding internal spill/snapshot directories.
 * Used by the round loop guard (ADR-0086) so mutating build/bundle shell commands count as
 * genuine progress while non-mutating network/DNS/environment probe shell commands do not.
 */
export function computeWorkspaceFingerprint(workspaceAbs: string): string {
  if (!existsSync(workspaceAbs)) return 'empty';
  const hash = createHash('sha256');
  let visited = 0;
  const walk = (dirAbs: string, relPrefix: string, shallowOnly: boolean): void => {
    if (visited >= MAX_WORKSPACE_FINGERPRINT_ENTRIES) return;
    let entries: string[];
    try {
      entries = readdirSync(dirAbs).sort();
    } catch {
      return;
    }
    for (const name of entries) {
      if (visited >= MAX_WORKSPACE_FINGERPRINT_ENTRIES) break;
      if (!relPrefix && (name === 'tool-outputs' || name === '.snapshots')) continue;
      const rel = relPrefix ? `${relPrefix}/${name}` : name;
      const abs = join(dirAbs, name);
      let stat;
      try {
        stat = lstatSync(abs);
      } catch {
        continue;
      }
      visited += 1;
      const kind = stat.isDirectory() ? 'd' : stat.isSymbolicLink() ? 'l' : 'f';
      hash.update(`${kind}:${rel}:${stat.size}:${Math.trunc(stat.mtimeMs)}\n`);
      if (stat.isDirectory() && !shallowOnly) {
        // Record node_modules top-level entries without recursing through tens of thousands of files.
        walk(abs, rel, name === 'node_modules' || name === '.git');
      }
    }
  };
  walk(workspaceAbs, '', false);
  return hash.digest('hex');
}

export interface ExistingBoardRow {
  readonly id: string;
  readonly title: string;
  readonly config_json: string;
  readonly source_run_id: string | null;
}

/**
 * Domain-agnostic normalized title tokens (words + CJK 2-grams) for matching an existing app
 * board on explicit edit tasks without relying on any closed noun list (ADR-0113).
 */
export function boardTitleTokens(text: string): Set<string> {
  const cleaned = text
    .toLowerCase()
    .replace(/[^\p{L}\p{N}]+/gu, ' ')
    .trim();
  const tokens = new Set<string>();
  for (const part of cleaned.split(/\s+/)) {
    if (!part) continue;
    if (/^[\p{Script=Han}]+$/u.test(part)) {
      for (let i = 0; i + 2 <= part.length; i += 1) {
        tokens.add(part.slice(i, i + 2));
      }
      if (part.length >= 2) tokens.add(part);
    } else if (part.length >= 2) {
      tokens.add(part);
    }
  }
  return tokens;
}

export function findExistingBoardForTask(
  db: DatabaseSync,
  spec: WorkerTaskSpec,
): ExistingBoardRow | undefined {
  // A reopened acceptance attempt for the same run must update the same board in place.
  const ownRunBoard = db
    .prepare(
      `SELECT id, title, config_json, source_run_id FROM boards
       WHERE deleted_at IS NULL AND source_run_id = ?
       ORDER BY updated_at DESC LIMIT 1`,
    )
    .get(spec.runId) as unknown as ExistingBoardRow | undefined;
  if (ownRunBoard) return ownRunBoard;

  const candidates: string[] = [];
  if (typeof spec.metadata?.['board_id'] === 'string') {
    candidates.push(spec.metadata['board_id']);
  }
  for (const ref of spec.inputRefs) {
    if (/^brd_[a-z0-9_-]{4,48}$/i.test(ref)) {
      candidates.push(ref);
    }
  }
  const intentIdMatch = spec.intent.match(/\b(brd_[a-z0-9_-]{4,48})\b/i);
  if (intentIdMatch?.[1]) {
    candidates.push(intentIdMatch[1]);
  }
  for (const cand of candidates) {
    const row = db
      .prepare(
        'SELECT id, title, config_json, source_run_id FROM boards WHERE id = ? AND deleted_at IS NULL',
      )
      .get(cand) as unknown as ExistingBoardRow | undefined;
    if (row) return row;
  }

  const hay = `${spec.title} ${spec.intent}`;
  const isEditIntent =
    /(?:修改|改一下|改版|升级|优化|调整|更新|加上|加一行|补充|重做|微调|原应用|原来那个|同一个|原地|refine|update|edit|modify)/i.test(
      hay,
    );
  if (!isEditIntent) return undefined;

  const rows = db
    .prepare(
      'SELECT id, title, config_json, source_run_id FROM boards WHERE deleted_at IS NULL ORDER BY updated_at DESC LIMIT 20',
    )
    .all() as unknown as ExistingBoardRow[];
  if (rows.length === 0) return undefined;

  const quotedTitles: string[] = [];
  for (const m of hay.matchAll(/[「《"“]([^」》"”]{1,64})[」》"”]/g)) {
    const q = m[1]?.trim();
    if (q) quotedTitles.push(q);
  }
  for (const q of quotedTitles) {
    const hit = rows.find((b) => b.title.includes(q) || q.includes(b.title));
    if (hit) return hit;
  }

  const hayLower = hay.toLowerCase();
  const hayTokens = boardTitleTokens(hay);
  let bestRow: ExistingBoardRow | undefined;
  let bestScore = 0;
  for (const row of rows) {
    const titleLower = row.title.trim().toLowerCase();
    if (!titleLower) continue;
    if (titleLower.length >= 2 && hayLower.includes(titleLower)) {
      const score = titleLower.length + 10;
      if (score > bestScore) {
        bestScore = score;
        bestRow = row;
      }
      continue;
    }
    const titleTokens = boardTitleTokens(titleLower);
    if (titleTokens.size === 0) continue;
    let overlap = 0;
    for (const token of titleTokens) {
      if (hayTokens.has(token)) overlap += 1;
    }
    const ratio = overlap / titleTokens.size;
    if (overlap >= 2 || (titleTokens.size === 1 && overlap === 1) || ratio >= 0.5) {
      const score = overlap + ratio;
      if (score > bestScore) {
        bestScore = score;
        bestRow = row;
      }
    }
  }
  return bestScore > 0 ? bestRow : undefined;
}

export function extractBoardHtmlFromConfig(configJson: string): string | undefined {
  try {
    const parsed = JSON.parse(configJson) as { html?: unknown };
    return typeof parsed.html === 'string' && parsed.html.trim() ? parsed.html : undefined;
  } catch {
    return undefined;
  }
}

export function ensureCollectionDeliverablePublished(
  spec: WorkerTaskSpec,
  ctx: WorkerExecutionContext,
  state: {
    deliverables: WorkerDeliverable[];
    writtenPaths: Set<string>;
  },
): void {
  if (!ctx.deskBridge) return;
  if (state.deliverables.some((d) => Boolean(d.libraryItemId))) return;
  const hay = `${spec.title} ${spec.intent} ${spec.acceptanceCriteria.join(' ')}`;
  const taskKind =
    typeof spec.metadata?.['task_kind'] === 'string' ? spec.metadata['task_kind'] : undefined;
  const allowAnyDocFile =
    taskKind === 'document' ||
    /(?:保存到收藏|存入收藏|收进收藏|归档到收藏|放进收藏|保存到资料库|直接保存|collection|library|撰写|写一篇|报告|文档|整理成|markdown|\.md)/i.test(
      hay,
    );
  const workspacePrefix = `${spec.workspaceSubdir.replace(/^\/+|\/+$/g, '')}/`;
  const candidates = [...state.writtenPaths]
    .map((rawPath) => {
      const normalized = rawPath.replace(/\\/g, '/').replace(/^\/+/, '');
      return normalized.startsWith(workspacePrefix)
        ? normalized.slice(workspacePrefix.length)
        : normalized;
    })
    .filter((p) => !isInternalDeliverablePath(p))
    .filter((p) => allowAnyDocFile || /\.(?:md|pdf|docx|xlsx|pptx|csv)$/i.test(p))
    .map((p) => ({
      relPosix: p,
      score:
        (/\.(md|txt|csv|html)$/i.test(p) ? 4 : 0) +
        (/\p{Script=Han}/u.test(p) ? 3 : 0) +
        (p.endsWith('.md') ? 2 : 0),
    }))
    .sort((a, b) => b.score - a.score);

  // Publish every plausible deliverable (not just the top-scored one) so a run that
  // produced `a.md` + `b.html` + `c.png` yields three clickable cards. Bounded to keep
  // the reply readable; explicitly published files are left untouched.
  const MAX_AUTO_DELIVERABLES = 24;
  const chosenList = candidates.slice(0, MAX_AUTO_DELIVERABLES);
  if (chosenList.length === 0) return;
  const quotedTitle =
    chosenList.length === 1 ? hay.match(/[《「]([^》」]{1,80})[》」]/)?.[1]?.trim() : undefined;

  for (const chosen of chosenList) {
    const resolved = resolveWorkerFile(ctx.dataDir, spec.workspaceSubdir, chosen.relPosix);
    if (!existsSync(resolved.absPath)) continue;
    const canonicalPath = resolved.relPosix.replace(/^\/+/, '');
    const bytes = readFileSync(resolved.absPath);
    const mime = guessMimeType(resolved.absPath);
    const artifactKind: WorkerDeliverable['artifactKind'] = mime.includes('html')
      ? 'html_preview'
      : mime.includes('markdown') || resolved.absPath.endsWith('.md')
        ? 'markdown'
        : 'file';
    const baseFilename = resolved.absPath.split(/[\\/]/).at(-1) ?? spec.title;
    const title =
      quotedTitle && artifactKind === 'markdown'
        ? quotedTitle.endsWith('.md')
          ? quotedTitle
          : `${quotedTitle}.md`
        : baseFilename;

    const pub = ctx.deskBridge.publishLibraryItem({
      runId: spec.runId,
      title,
      artifactKind,
      mimeType: mime,
      bytes,
      tags: ['worker_deliverable'],
      sourcePath: canonicalPath,
    });
    const deliverable: WorkerDeliverable = {
      path: canonicalPath,
      title,
      artifactKind,
      mimeType: mime,
      bytes: bytes.byteLength,
      libraryItemId: pub.libraryItemId,
    };
    const existingIndex = state.deliverables.findIndex((d) => d.path === canonicalPath);
    if (existingIndex >= 0) {
      state.deliverables[existingIndex] = deliverable;
    } else {
      state.deliverables.push(deliverable);
    }
  }
  ctx.deskBridge.flushEvents();
}

export function sanitizeWorkerSummary(
  raw: string,
  title: string,
  deliverables: readonly WorkerDeliverable[],
): string {
  // Worker summaries are internal handoff/step records (never shown as user prose). Route
  // them through the single canonical projection boundary and fall back to a deterministic
  // completion line only when nothing usable remains.
  const trimmed = projectModelText(raw, { stripXmlTags: true });
  if (!trimmed) {
    return deliverables.some((d) => Boolean(d.libraryItemId))
      ? `已完成「${title}」，成果已整理并收进收藏。`
      : `已完成「${title}」。`;
  }
  return trimmed;
}

export async function runWorkerAcceptanceGateChecks(params: {
  readonly spec: WorkerTaskSpec;
  readonly ctx: WorkerExecutionContext;
  readonly stepIndexRef: { current: number };
  readonly acceptanceRecordRef: { current: AcceptanceResultRecord | null };
}): Promise<AcceptanceResultRecord> {
  const { spec, ctx, stepIndexRef, acceptanceRecordRef } = params;
  if (acceptanceRecordRef.current) return acceptanceRecordRef.current;
  const workspaceAbs = resolveSafeDataPath(ctx.dataDir, spec.workspaceSubdir).absPath;
  const checks = findDeclaredWorkspaceChecks(workspaceAbs);
  const record = await runWorkspaceChecks({
    dataDir: ctx.dataDir,
    workspaceSubdir: spec.workspaceSubdir,
    runId: spec.runId,
    checks,
    sandboxClient: ctx.sandboxClient,
    sandboxAvailable: ctx.sandboxAvailable,
    sandboxImage: ctx.sandboxImage,
    mode: getLatestAcceptanceCriteria(ctx.db, spec.runId).length > 0 ? 'hard' : 'advisory',
    ...(ctx.routineId ? { routineId: ctx.routineId } : {}),
    ...(ctx.permissionMode ? { permissionMode: ctx.permissionMode } : {}),
    abortSignal: ctx.abortSignal,
  });
  for (const check of record.checks) {
    recordWorkerStepRow(
      ctx,
      spec.runId,
      stepIndexRef.current++,
      `检查：${check.name}`,
      'worker.acceptance',
      check.ok,
      undefined,
      `\`${check.command}\` 退出码 ${check.exit_code ?? 'n/a'}${check.timed_out ? '（超时）' : ''}${
        check.error ? `\n\n${check.error}` : ''
      }${check.output ? `\n\n\`\`\`\n${check.output.slice(0, 900)}\n\`\`\`` : ''}`,
      {
        check: check.name,
        exitCode: check.exit_code,
        ...(check.output_ref ? { output_ref: check.output_ref } : {}),
      },
    );
  }
  persistAcceptanceResult(ctx.db, spec.runId, record);
  acceptanceRecordRef.current = record;
  return record;
}

export async function completeWorkerRun(params: {
  readonly spec: WorkerTaskSpec;
  readonly ctx: WorkerExecutionContext;
  readonly state: WorkerToolsSessionState;
  readonly appMode: boolean;
  readonly summaryRaw: string;
  readonly round: number;
  readonly forceAcceptancePassed: boolean;
  readonly stepIndexRef: { current: number };
  readonly acceptanceRecordRef: { current: AcceptanceResultRecord | null };
}): Promise<WorkerRunResult> {
  const {
    spec,
    ctx,
    state,
    appMode,
    summaryRaw,
    round,
    forceAcceptancePassed,
    stepIndexRef,
    acceptanceRecordRef,
  } = params;
  const role: SubagentRole = spec.agentRole ?? 'worker';
  if (role !== 'worker') {
    const summary = sanitizeWorkerSummary(summaryRaw, spec.title, state.deliverables);
    recordWorkerStepRow(
      ctx,
      spec.runId,
      stepIndexRef.current++,
      '已完成',
      'worker.complete',
      true,
      undefined,
      summary,
    );
    saveLoopState(ctx.db, spec.runId, { round, step_index: stepIndexRef.current });
    return {
      status: 'completed',
      summary,
      artifacts: state.deliverables,
      acceptancePassed: true,
    };
  }
  if (appMode) {
    const publishedApps = state.deliverables.filter((deliverable) => deliverable.isBoard);
    if (!state.finishAccepted || publishedApps.length === 0) {
      const failureSummary = state.finishAccepted
        ? `任务未能完成：应用尚未通过验证并发布。`
        : `任务未能完成：应用没有通过验证与发布，未生成可交付的最终应用。`;
      recordWorkerStepRow(
        ctx,
        spec.runId,
        stepIndexRef.current++,
        '应用未通过验证',
        'worker.complete',
        false,
        undefined,
        failureSummary,
      );
      saveLoopState(ctx.db, spec.runId, { round, step_index: stepIndexRef.current });
      return {
        status: 'failed',
        summary: failureSummary,
        artifacts: [],
        acceptancePassed: false,
        errorCode: 'ERR_INTERACTIVE_APP_INVALID',
        errorMessage: failureSummary,
      };
    }
  }
  ensureCollectionDeliverablePublished(spec, ctx, state);
  let record: AcceptanceResultRecord;
  try {
    record = await runWorkerAcceptanceGateChecks({
      spec,
      ctx,
      stepIndexRef,
      acceptanceRecordRef,
    });
  } catch (err) {
    if (err instanceof AiloraError && err.code === 'ERR_APPROVAL_REQUIRED') {
      const approvalRequest = err.details?.['approval_request'];
      if (approvalRequest && typeof approvalRequest === 'object') {
        const pending = approvalRequest as WorkerApprovalRequest;
        ctx.onApprovalRequired?.(pending);
        state.pendingApproval = pending;
        saveLoopState(ctx.db, spec.runId, { round, step_index: stepIndexRef.current });
        recordCheckpointRow(
          ctx,
          spec.runId,
          stepIndexRef.current,
          JSON.stringify({ round, awaiting: 'approval', approval_request: pending }),
          'awaiting_approval',
        );
        return {
          status: 'interrupted',
          summary: `任务「${spec.title}」停在这里，等你确认：${pending.impact_summary}`,
          artifacts: state.deliverables,
          acceptancePassed: false,
          interruption: { awaiting: 'approval', approval_request: pending },
        };
      }
    }
    throw err;
  }
  const criteriaPresent = getLatestAcceptanceCriteria(ctx.db, spec.runId).length > 0;
  const acceptancePassed = criteriaPresent
    ? record.checks_run > 0
      ? record.passed
      : forceAcceptancePassed
    : true;
  const summary = sanitizeWorkerSummary(summaryRaw, spec.title, state.deliverables);
  recordWorkerStepRow(
    ctx,
    spec.runId,
    stepIndexRef.current++,
    '已完成',
    'worker.complete',
    true,
    undefined,
    summary,
  );
  saveLoopState(ctx.db, spec.runId, { round, step_index: stepIndexRef.current });
  return {
    status: 'completed',
    summary,
    artifacts: state.deliverables,
    acceptancePassed,
  };
}

export function handlePendingWorkerInterruption(params: {
  readonly spec: WorkerTaskSpec;
  readonly ctx: WorkerExecutionContext;
  readonly state: WorkerToolsSessionState;
  readonly round: number;
  readonly stepIndex: number;
}): WorkerRunResult | null {
  const { spec, ctx, state, round, stepIndex } = params;
  if (state.pendingPaymentReconfirm) {
    const pending = state.pendingPaymentReconfirm;
    saveLoopState(ctx.db, spec.runId, { round, step_index: stepIndex });
    recordCheckpointRow(
      ctx,
      spec.runId,
      stepIndex,
      JSON.stringify({
        round,
        awaiting: 'payment_reconfirm',
        checkpoint_id: pending.checkpoint_id,
        spend_fingerprint: pending.spend_fingerprint,
        spend: pending.spend,
        payment_request: pending.payment_request,
        previous_approval_id: pending.previous_approval_id ?? null,
      }),
      'awaiting_approval',
    );
    return {
      status: 'interrupted',
      summary: `任务「${spec.title}」停在这里，等你重新确认支付。`,
      artifacts: state.deliverables,
      acceptancePassed: false,
      interruption: { awaiting: 'payment_reconfirm', ...pending },
    };
  }
  if (state.pendingCheckpoint) {
    const pending = state.pendingCheckpoint;
    saveLoopState(ctx.db, spec.runId, { round, step_index: stepIndex });
    recordCheckpointRow(
      ctx,
      spec.runId,
      stepIndex,
      JSON.stringify({
        round,
        awaiting: 'checkpoint',
        checkpoint_request: pending.request,
        pending_checkpoint_key: pending.request.checkpoint_key ?? null,
        ...(pending.payment_request ? { payment_request: pending.payment_request } : {}),
        ...(pending.merge_payment ? { merge_payment: true } : {}),
        ...(pending.spend_fingerprint ? { spend_fingerprint: pending.spend_fingerprint } : {}),
      }),
      'awaiting_user',
    );
    return {
      status: 'interrupted',
      summary: `任务「${spec.title}」停在这里，等你确认：${pending.request.title}`,
      artifacts: state.deliverables,
      acceptancePassed: false,
      interruption: {
        awaiting: 'checkpoint',
        checkpoint_request: pending.request,
        ...(pending.payment_request ? { payment_request: pending.payment_request } : {}),
        ...(pending.merge_payment ? { merge_payment: true } : {}),
        ...(pending.spend_fingerprint ? { spend_fingerprint: pending.spend_fingerprint } : {}),
      },
    };
  }
  if (state.pendingBrowserTakeover) {
    const pending = state.pendingBrowserTakeover;
    saveLoopState(ctx.db, spec.runId, { round, step_index: stepIndex });
    recordCheckpointRow(
      ctx,
      spec.runId,
      stepIndex,
      JSON.stringify({
        round,
        awaiting: 'browser_takeover',
        browser_session_id: pending.session_id,
        reason: pending.reason,
        ...(pending.site ? { site: pending.site } : {}),
        ...(pending.url ? { url: pending.url } : {}),
      }),
      'awaiting_user',
    );
    return {
      status: 'interrupted',
      summary: `任务「${spec.title}」停在网页操作，等你接管完成后点「还给 Ailora」就会自动继续。`,
      artifacts: state.deliverables,
      acceptancePassed: false,
      interruption: { awaiting: 'browser_takeover', ...pending },
    };
  }
  if (state.pendingApproval) {
    const pending = state.pendingApproval;
    saveLoopState(ctx.db, spec.runId, { round, step_index: stepIndex });
    recordCheckpointRow(
      ctx,
      spec.runId,
      stepIndex,
      JSON.stringify({
        round,
        awaiting: 'approval',
        approval_request: pending,
      }),
      'awaiting_approval',
    );
    return {
      status: 'interrupted',
      summary: `任务「${spec.title}」停在这里，等你确认：${pending.impact_summary}`,
      artifacts: state.deliverables,
      acceptancePassed: false,
      interruption: { awaiting: 'approval', approval_request: pending },
    };
  }
  return null;
}

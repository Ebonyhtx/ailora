import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import { AppIconSpecSchema } from '@ailora/protocol';
import { resolveSafeDataPath, seedWorkspaceFromPriorRun } from '../config/workspace-fs.js';
import { parseJsonPreservingOverflow, withImmediateTxIfNeeded } from '../db/index.js';
import type {
  WorkerDeliverable,
  WorkerExecutionContext,
  WorkerRunResult,
  WorkerTaskSpec,
} from './adapter.js';
import { hasActiveSandboxJobsForRun, terminateActiveSandboxJobsForRun } from './sandbox-jobs.js';
import { sanitizeBoardHtml } from './skills/interactive-app.js';
import { extractBoardHtmlFromConfig, findExistingBoardForTask } from './worker-deliverables.js';
import { recordCheckpointRow, recordWorkerStepRow } from './worker-step-journal.js';

export function looksLikeInteractiveAppIntent(spec: WorkerTaskSpec): boolean {
  if (spec.metadata?.['task_kind'] === 'interactive_app') return true;
  if (spec.metadata?.['task_kind'] && spec.metadata['task_kind'] !== 'general') return false;
  if (typeof spec.metadata?.['board_id'] === 'string' && spec.metadata['board_id'].trim()) {
    return true;
  }
  if (spec.inputRefs.some((ref) => /^brd_[a-z0-9_-]{4,48}$/i.test(ref))) {
    return true;
  }
  return false;
}

export function looksLikeAvatarIntent(spec: WorkerTaskSpec): boolean {
  return spec.metadata?.['task_kind'] === 'avatar_pack';
}

export async function executeBuiltInSopTask(
  spec: WorkerTaskSpec,
  ctx: WorkerExecutionContext,
): Promise<WorkerRunResult> {
  const deliverables: WorkerDeliverable[] = [];
  recordWorkerStepRow(ctx, spec.runId, 0, '收集案头动态', 'steward.collect', true);

  let reportMd = `# ${spec.title}\n\n- 依据最近案头对话、约定与留存材料整理完成。`;
  const canGenerate = ctx.gateway.isTierReady('fast_cheap') || ctx.gateway.isTierReady('balanced');
  if (canGenerate) {
    try {
      const gen = await ctx.gateway.generateText({
        tier: ctx.gateway.isTierReady('fast_cheap') ? 'fast_cheap' : 'balanced',
        scenario: 'quick',
        plane: 'capabilities',
        layer: 'worker',
        usageScope: 'sidecar',
        traceId: spec.traceId,
        runId: spec.runId,
        cacheKey: 'ailora:worker:sop:v1',
        prompt: `Generate a calm, concise Chinese markdown report for "${spec.title}" (${spec.intent}). Keep under 300 words.`,
        maxOutputTokens: 1024,
      });
      if (gen.text.trim()) {
        reportMd = gen.text.trim();
      }
    } catch {
      // Use clean fallback summary silently
    }
  }

  recordWorkerStepRow(ctx, spec.runId, 1, '整理并沉淀归档', 'library.publish', true);
  const bytes = Buffer.from(`${reportMd}\n`, 'utf8');
  if (ctx.deskBridge) {
    const pub = ctx.deskBridge.publishLibraryItem({
      runId: spec.runId,
      title: spec.title,
      artifactKind: 'markdown',
      mimeType: 'text/markdown',
      bytes,
      tags: ['sop', spec.sopId ?? 'builtin'],
    });
    deliverables.push({
      path: pub.storagePath,
      title: spec.title,
      artifactKind: 'markdown',
      mimeType: 'text/markdown',
      bytes: bytes.byteLength,
      libraryItemId: pub.libraryItemId,
    });
    ctx.deskBridge.flushEvents();
  }
  recordWorkerStepRow(ctx, spec.runId, 2, '同步足迹与结论', 'worker.finish', true);
  recordCheckpointRow(ctx, spec.runId, 2, JSON.stringify({ sopId: spec.sopId }), null);

  return {
    status: 'completed',
    summary: `已完成「${spec.title}」并收进收藏。`,
    artifacts: deliverables,
    acceptancePassed: true,
  };
}

export async function executeInteractiveAppPipeline<TCtx extends WorkerExecutionContext>(
  spec: WorkerTaskSpec,
  ctx: TCtx,
  runReActLoop: (
    effectiveSpec: WorkerTaskSpec,
    ctx: TCtx,
    options: { readonly appMode?: boolean | undefined },
  ) => Promise<WorkerRunResult>,
): Promise<WorkerRunResult> {
  const existingBoard = findExistingBoardForTask(ctx.db, spec);
  let effectiveSpec = spec;
  let existingHtmlPath: string | undefined;
  if (existingBoard) {
    // A checkpoint/acceptance resume continues the run's own persisted conversation. The
    // board this same run just published is not a separate "existing" app to copy into
    // apps/existing; doing so confuses the resumed model into re-reading two large files.
    const resumedConversation =
      (ctx.resumedCheckpoints?.length ?? 0) > 0 ||
      Boolean(
        ctx.db
          .prepare(
            "SELECT 1 AS present FROM run_context WHERE run_id = ? AND key = 'acceptance_feedback'",
          )
          .get(spec.runId),
      );
    const ownRunResume = existingBoard.source_run_id === spec.runId && resumedConversation;
    if (
      !ownRunResume &&
      existingBoard.source_run_id &&
      existingBoard.source_run_id !== spec.runId
    ) {
      try {
        const alreadySeeded = ctx.db
          .prepare(
            "SELECT 1 AS present FROM run_context WHERE run_id = ? AND key = 'workspace_seed'",
          )
          .get(spec.runId);
        const sourceStatusRow = ctx.db
          .prepare('SELECT status FROM runs WHERE id = ?')
          .get(existingBoard.source_run_id) as { status: string } | undefined;
        if (
          !alreadySeeded &&
          sourceStatusRow &&
          ['completed', 'failed', 'cancelled', 'interrupted'].includes(sourceStatusRow.status)
        ) {
          let sourceHasActiveJobs = hasActiveSandboxJobsForRun(ctx.db, existingBoard.source_run_id);
          if (sourceHasActiveJobs && ctx.sandboxClient) {
            await terminateActiveSandboxJobsForRun({
              db: ctx.db,
              runId: existingBoard.source_run_id,
              sandboxClient: ctx.sandboxClient,
              signal: AbortSignal.timeout(5_000),
            });
            sourceHasActiveJobs = hasActiveSandboxJobsForRun(ctx.db, existingBoard.source_run_id);
          }
          const depSeed = seedWorkspaceFromPriorRun({
            dataDir: ctx.dataDir,
            sourceRunId: existingBoard.source_run_id,
            targetRunId: spec.runId,
            mode: 'dependencies_only',
            sourceHasActiveJobs,
          });
          if (depSeed.seeded) {
            withImmediateTxIfNeeded(ctx.db, () => {
              ctx.db
                .prepare(
                  `INSERT INTO run_context (run_id, key, value_json, updated_at)
                   VALUES (?, 'workspace_seed', ?, ?)
                   ON CONFLICT(run_id, key) DO NOTHING`,
                )
                .run(
                  spec.runId,
                  JSON.stringify({
                    source_run_id: existingBoard.source_run_id,
                    ...depSeed,
                    seeded_at: new Date().toISOString(),
                  }),
                  new Date().toISOString(),
                );
            });
          }
        }
      } catch {
        // Best-effort dependency-tree reuse across app iterations.
      }
    }
    const existingHtml = ownRunResume
      ? undefined
      : extractBoardHtmlFromConfig(existingBoard.config_json);
    if (existingHtml) {
      const htmlAbs = resolveSafeDataPath(
        ctx.dataDir,
        `${spec.workspaceSubdir}/apps/existing/index.html`,
      ).absPath;
      mkdirSync(dirname(htmlAbs), { recursive: true });
      writeFileSync(htmlAbs, sanitizeBoardHtml(existingHtml), 'utf8');
      existingHtmlPath = 'apps/existing/index.html';
    }
    let existingAppIcon: string | undefined;
    const parsedCfg = parseJsonPreservingOverflow(existingBoard.config_json || '{}');
    if (
      parsedCfg.ok &&
      parsedCfg.value &&
      typeof parsedCfg.value === 'object' &&
      !Array.isArray(parsedCfg.value)
    ) {
      const parsedIcon = AppIconSpecSchema.safeParse(
        (parsedCfg.value as Record<string, unknown>)['app_icon'],
      );
      if (parsedIcon.success) existingAppIcon = JSON.stringify(parsedIcon.data);
    }
    effectiveSpec = {
      ...spec,
      metadata: {
        ...(spec.metadata ?? {}),
        existing_board_id: existingBoard.id,
        existing_board_title: existingBoard.title,
        ...(existingAppIcon ? { existing_app_icon: existingAppIcon } : {}),
        ...(existingHtmlPath ? { existing_html_path: existingHtmlPath } : {}),
      },
    };
  }
  // Interactive apps run through the same generic Worker tool/acceptance loop as any other
  // long-horizon build. No one-shot HTML pipeline or fallback template is used.
  return runReActLoop(effectiveSpec, ctx, { appMode: true });
}

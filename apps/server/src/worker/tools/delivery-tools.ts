import { existsSync, lstatSync, readFileSync, statSync } from 'node:fs';
import { tool, type ToolSet } from 'ai';
import { z } from 'zod';
import {
  AiloraError,
  GOAL_WORKSPACE_HTTP_MAX_FILE_CHARS,
  PublishInputSchema,
  SUBAGENT_INTERNAL_FINDINGS_MAX_CHARS,
  TOOL_REGISTRY,
  ToolAppIconSpecSchema,
  WORKER_FINISH_INTERNAL_FINDINGS_MAX_CHARS,
  WORKER_FINISH_SUMMARY_MAX_CHARS,
  clipUntrustedText,
  normalizeAppIconSpec,
  stripInlineMarkdownForPlainTitle,
  type PublishInput,
} from '@ailora/protocol';
import {
  authorizeGoalReversibleWrite,
  authorizeGoalWorkspaceCommit,
  commitGoalReversibleWrite,
  commitGoalWorkspaceChanges,
} from '../../approval/index.js';
import {
  purgeUnreferencedLibraryStoragePath,
  scanBundleDirectory,
  storeBundleDirectory,
} from '../../config/bundle-static.js';
import {
  hasValidHostHtmlSmokeReceiptForHtml,
  recordHostHtmlSmokeReceipt,
} from '../../config/html-smoke-receipt.js';
import { projectGoalWorkspaceToSharedDir } from '../../config/shared-workspace.js';
import { guessMimeType } from '../../config/workspace-fs.js';
import {
  appendAuditLog,
  applyWorkerPlanUpdate,
  getBriefRevisionStatus,
  withImmediateTx,
} from '../../db/index.js';
import { projectModelText } from '../../llm/projection.js';
import type { WorkerApprovalRequest, WorkerDeliverable } from '../adapter.js';
import { derivePublishedCollectionTitle, resolveWorkerFile } from '../builtin-tool-utils.js';
import { normalizeWorkerCheckpointRequest } from '../checkpoint-evidence.js';
import { isInternalDeliverablePath } from '../deliverable-filter.js';
import {
  sanitizeBoardHtml,
  verifyInteractiveAppBundle,
  verifyInteractiveAppHtml,
} from '../skills/interactive-app.js';
import type { WorkerToolsContext } from './context.js';

function isScratchWorkspacePath(rawPath: string): boolean {
  const norm = rawPath.replace(/\\/g, '/').replace(/^\/+/, '');
  return (
    norm === '.scratch' ||
    norm.startsWith('.scratch/') ||
    norm.includes('/.scratch/') ||
    norm.startsWith('workspace/.scratch/')
  );
}

/**
 * ADR-0123 Stage 0.2: Converged explicit delivery boundary tool (`publish(kind: 'file' | 'app')`)
 * matching `PublishInputSchema`. Workspace files remain private/silent by default; only files and
 * verified interactive apps/bundles explicitly passed to `publish` enter Collection & Apps.
 */
export function createPublishTool(toolsCtx: WorkerToolsContext): NonNullable<ToolSet[string]> {
  const {
    spec,
    ctx,
    state,
    pathPolicyDenialFromError,
    toolIdemKey,
    cachedIdempotentResult,
    rememberIdempotentResult,
    startStep,
    endStep,
  } = toolsCtx;

  return tool({
    description:
      TOOL_REGISTRY['publish']?.description ??
      'Publish deliverable to Collection (kind=file, path) or verified HTML app/bundle (kind=app, html_path|bundle_dir).',
    inputSchema: PublishInputSchema,
    execute: async (rawInput: PublishInput) => {
      const input = PublishInputSchema.parse(rawInput);
      const idemKey = toolIdemKey('publish', input.idempotency_key, {
        kind: input.kind,
        path: input.path ?? null,
        html_path: input.html_path ?? null,
        bundle_dir: input.bundle_dir ?? null,
        title: input.title ?? null,
        deliverable_key: input.deliverable_key ?? null,
      });
      const replayed = cachedIdempotentResult(idemKey);
      if (replayed) return replayed;

      if (!ctx.deskBridge) {
        return {
          ok: false,
          error: 'Desk bridge unavailable; cannot publish deliverables to Collection or Apps.',
        };
      }

      if (input.kind === 'file') {
        const relPath = input.path!;
        const normRequested = relPath.replace(/\\/g, '/').replace(/^\/+/, '');
        if (
          isScratchWorkspacePath(relPath) ||
          isScratchWorkspacePath(normRequested) ||
          isInternalDeliverablePath(relPath) ||
          isInternalDeliverablePath(normRequested)
        ) {
          return {
            ok: false,
            error_code: 'ERR_VALIDATION',
            error: `Path "${relPath}" is an internal/scratch artifact and cannot be published to Collection.`,
          };
        }
        let resolved: ReturnType<typeof resolveWorkerFile>;
        try {
          resolved = resolveWorkerFile(ctx.dataDir, spec.workspaceSubdir, relPath);
        } catch (err) {
          if (
            err instanceof AiloraError &&
            (err.code === 'ERR_AUTH_FORBIDDEN' || err.code === 'ERR_POLICY_DENIED')
          ) {
            return pathPolicyDenialFromError('publish', err, relPath);
          }
          return { ok: false, error: err instanceof Error ? err.message : 'Path is not allowed.' };
        }
        const normRel = resolved.relPosix.replace(/^\//, '');
        if (
          isScratchWorkspacePath(normRel) ||
          isInternalDeliverablePath(normRel, { workspaceSubdir: spec.workspaceSubdir })
        ) {
          return {
            ok: false,
            error_code: 'ERR_VALIDATION',
            error: `Path "${normRel}" is an internal/scratch artifact and cannot be published to Collection.`,
          };
        }
        if (!existsSync(resolved.absPath) || !statSync(resolved.absPath).isFile()) {
          return { ok: false, error: `File "${relPath}" not found in workspace.` };
        }
        const sid = startStep(
          `正在发布文件：${input.title ?? relPath}`,
          'worker.publish',
          `将 \`${normRel}\` 发布到收藏。`,
          { kind: 'file', path: normRel },
        );
        const bytes = readFileSync(resolved.absPath);
        const mimeType = input.mime_type?.trim() || guessMimeType(resolved.absPath);
        const artifactKind: WorkerDeliverable['artifactKind'] = mimeType.includes('html')
          ? 'html_preview'
          : mimeType.includes('markdown') || resolved.absPath.endsWith('.md')
            ? 'markdown'
            : mimeType.startsWith('image/') ||
                mimeType.startsWith('video/') ||
                mimeType.startsWith('audio/')
              ? 'media'
              : 'file';
        const markdownText = artifactKind === 'markdown' ? bytes.toString('utf8') : '';
        const title = derivePublishedCollectionTitle(
          normRel,
          markdownText,
          input.title,
          artifactKind,
        );
        const pub = ctx.deskBridge.publishLibraryItem({
          runId: spec.runId,
          title,
          artifactKind,
          mimeType,
          bytes,
          tags: ['worker_deliverable'],
          sourcePath: normRel,
        });
        ctx.deskBridge.flushEvents();
        const deliverable: WorkerDeliverable = {
          path: normRel,
          title,
          artifactKind,
          mimeType,
          bytes: bytes.byteLength,
          libraryItemId: pub.libraryItemId,
        };
        const existingIdx = state.deliverables.findIndex((d) => d.path === normRel && !d.isBoard);
        if (existingIdx >= 0) state.deliverables[existingIdx] = deliverable;
        else state.deliverables.push(deliverable);
        endStep(
          sid,
          `已发布文件：${title}`,
          'worker.publish',
          true,
          `已将 \`${normRel}\` 收进收藏（${bytes.byteLength} 字节）。`,
          { kind: 'file', library_item_id: pub.libraryItemId, path: normRel },
          { kind: 'file', path: normRel },
        );
        const result = {
          ok: true,
          kind: 'file',
          library_item_id: pub.libraryItemId,
          storage_path: pub.storagePath,
          path: normRel,
          title,
          artifact_kind: artifactKind,
          mime_type: mimeType,
          bytes: bytes.byteLength,
        };
        rememberIdempotentResult(idemKey, 'publish', result);
        return result;
      }

      // kind === 'app'
      if (spec.metadata?.['task_kind'] === 'document') {
        return {
          ok: false,
          error:
            'Document/essay tasks must save only clean Markdown/document files into Collection; do NOT publish HTML apps.',
        };
      }
      const key = input.deliverable_key?.trim() || 'app';
      const appMode = input.app_mode ?? 'interactive';
      const title = input.title!;
      const summary = input.summary!;
      const sourcePath = input.html_path ?? input.bundle_dir ?? '';
      const existingBoardId =
        typeof spec.metadata?.['existing_board_id'] === 'string' && key === 'app'
          ? spec.metadata['existing_board_id']
          : undefined;
      const sid = startStep(
        `正在核验并发布应用：${title}`,
        'worker.publish',
        `核验并发布应用 \`${sourcePath}\`。`,
        { kind: 'app', deliverable_key: key, source_path: sourcePath },
      );

      let pendingBundleStoragePath: string | null = null;
      try {
        if (input.bundle_dir) {
          let dirRes: ReturnType<typeof resolveWorkerFile>;
          try {
            dirRes = resolveWorkerFile(ctx.dataDir, spec.workspaceSubdir, input.bundle_dir);
          } catch (err) {
            if (
              err instanceof AiloraError &&
              (err.code === 'ERR_AUTH_FORBIDDEN' || err.code === 'ERR_POLICY_DENIED')
            ) {
              return pathPolicyDenialFromError('publish', err, input.bundle_dir);
            }
            throw err;
          }
          let bundleStat;
          try {
            bundleStat = lstatSync(dirRes.absPath);
          } catch {
            endStep(
              sid,
              `发布应用失败：${title}`,
              'worker.publish',
              false,
              `Bundle directory "${input.bundle_dir}" not found.`,
              { kind: 'app' },
              { sourcePath },
            );
            return {
              ok: false,
              kind: 'app',
              error: `Bundle directory "${input.bundle_dir}" not found.`,
            };
          }
          if (bundleStat.isSymbolicLink() || !bundleStat.isDirectory()) {
            const msg = `Bundle path "${input.bundle_dir}" must be a real directory (no symlink).`;
            endStep(sid, `发布应用失败：${title}`, 'worker.publish', false, msg, {}, { sourcePath });
            return { ok: false, kind: 'app', error: msg };
          }
          const scan = scanBundleDirectory(dirRes.absPath);
          if (!scan.ok || !scan.manifest || !scan.manifestJson) {
            const msg = scan.errors.slice(0, 8).join('; ') || 'Bundle static validation failed.';
            endStep(sid, `发布应用失败：${title}`, 'worker.publish', false, msg, {}, { sourcePath });
            return { ok: false, kind: 'app', error: msg };
          }
          const stored = storeBundleDirectory(ctx.dataDir, dirRes.absPath, { scan });
          pendingBundleStoragePath = stored.storagePath;
          const verification = await verifyInteractiveAppBundle({
            dataDir: ctx.dataDir,
            storagePath: stored.storagePath,
            manifestJson: stored.manifestJson,
            runBrowserSmoke: true,
            browserPort: ctx.browserSessionManager,
            runId: spec.runId,
          });
          if (!verification.ok || !verification.verifiable) {
            purgeUnreferencedLibraryStoragePath(ctx.db, ctx.dataDir, pendingBundleStoragePath);
            pendingBundleStoragePath = null;
            const msg =
              verification.errors.join('; ') || 'Bundle verification unavailable or failed.';
            endStep(sid, `发布应用失败：${title}`, 'worker.publish', false, msg, {}, { sourcePath });
            return { ok: false, kind: 'app', error: msg };
          }
          const normPath = dirRes.relPosix.replace(/^\//, '');
          const prePublished = state.deliverables.find(
            (d) => !d.isBoard && Boolean(d.libraryItemId) && d.path === normPath,
          );
          const published = ctx.deskBridge.publishBoard({
            runId: spec.runId,
            ...(existingBoardId ? { boardId: existingBoardId } : {}),
            ...(prePublished?.libraryItemId
              ? { entryLibraryItemId: prePublished.libraryItemId }
              : {}),
            deliverableKey: key,
            title,
            summary,
            appMode,
            ...(input.app_icon
              ? {
                  appIcon: normalizeAppIconSpec(
                    ToolAppIconSpecSchema.parse(input.app_icon),
                  ),
                }
              : {}),
            presentationSurface: 'app_bundle',
            html: '',
            bundleStoragePath: stored.storagePath,
            bundleManifestJson: stored.manifestJson,
          });
          pendingBundleStoragePath = null;
          ctx.deskBridge.flushEvents();
          const deliverable: WorkerDeliverable = {
            path: normPath,
            title,
            artifactKind: 'html_preview',
            mimeType: 'text/html',
            bytes: stored.manifest.total_bytes,
            isBoard: true,
            boardId: published.boardId,
            libraryItemId: published.libraryItemId,
            presentationSurface: 'app_bundle',
          };
          const existingIdx = state.deliverables.findIndex(
            (d) => d.boardId === published.boardId || d.path === normPath,
          );
          if (existingIdx >= 0) state.deliverables[existingIdx] = deliverable;
          else state.deliverables.push(deliverable);
          endStep(
            sid,
            `已发布应用包：${title}`,
            'worker.publish',
            true,
            `已核验并发布多文件应用包 \`${normPath}\`。`,
            { kind: 'app', board_id: published.boardId, presentation_surface: 'app_bundle' },
            { sourcePath },
          );
          const result = {
            ok: true,
            kind: 'app',
            presentation_surface: 'app_bundle',
            deliverable_key: key,
            board_id: published.boardId,
            library_item_id: published.libraryItemId,
            slug: published.slug,
            title,
            path: normPath,
            ...(verification.warnings.length > 0 ? { warnings: [...verification.warnings] } : {}),
          };
          rememberIdempotentResult(idemKey, 'publish', result);
          return result;
        }

        // Single-file micro_card via html_path
        const htmlPath = input.html_path!;
        let htmlRes: ReturnType<typeof resolveWorkerFile>;
        try {
          htmlRes = resolveWorkerFile(ctx.dataDir, spec.workspaceSubdir, htmlPath);
        } catch (err) {
          if (
            err instanceof AiloraError &&
            (err.code === 'ERR_AUTH_FORBIDDEN' || err.code === 'ERR_POLICY_DENIED')
          ) {
            return pathPolicyDenialFromError('publish', err, htmlPath);
          }
          throw err;
        }
        if (!existsSync(htmlRes.absPath) || !statSync(htmlRes.absPath).isFile()) {
          const msg = `Board HTML "${htmlPath}" not found.`;
          endStep(sid, `发布应用失败：${title}`, 'worker.publish', false, msg, {}, { sourcePath });
          return { ok: false, kind: 'app', error: msg };
        }
        const rawHtml = readFileSync(htmlRes.absPath, 'utf8');
        const alreadySmokeVerified = hasValidHostHtmlSmokeReceiptForHtml(
          ctx.db,
          spec.runId,
          rawHtml,
        );
        const verification = await verifyInteractiveAppHtml(rawHtml, {
          runBrowserSmoke: !alreadySmokeVerified,
          browserPort: ctx.browserSessionManager,
          runId: spec.runId,
        });
        if (!verification.ok || !verification.verifiable) {
          const msg =
            verification.errors.join('; ') || 'HTML app verification unavailable or failed.';
          endStep(sid, `发布应用失败：${title}`, 'worker.publish', false, msg, {}, { sourcePath });
          return { ok: false, kind: 'app', error: msg };
        }
        if (verification.smokeTestedInBrowser) {
          recordHostHtmlSmokeReceipt(ctx.db, spec.runId, {
            rawHtml,
            sanitizedHtml: sanitizeBoardHtml(rawHtml),
          });
        }
        const normPath = htmlRes.relPosix.replace(/^\//, '');
        const prePublished = state.deliverables.find(
          (d) => !d.isBoard && Boolean(d.libraryItemId) && d.path === normPath,
        );
        const published = ctx.deskBridge.publishBoard({
          runId: spec.runId,
          ...(existingBoardId ? { boardId: existingBoardId } : {}),
          ...(prePublished?.libraryItemId
            ? { entryLibraryItemId: prePublished.libraryItemId }
            : {}),
          deliverableKey: key,
          title,
          summary,
          appMode,
          ...(input.app_icon
            ? {
                appIcon: normalizeAppIconSpec(ToolAppIconSpecSchema.parse(input.app_icon)),
              }
            : {}),
          presentationSurface: 'micro_card',
          html: sanitizeBoardHtml(rawHtml),
        });
        ctx.deskBridge.flushEvents();
        const deliverable: WorkerDeliverable = {
          path: normPath,
          title,
          artifactKind: 'html_preview',
          mimeType: 'text/html',
          bytes: Buffer.byteLength(rawHtml, 'utf8'),
          isBoard: true,
          boardId: published.boardId,
          libraryItemId: published.libraryItemId,
          presentationSurface: 'micro_card',
        };
        const existingIdx = state.deliverables.findIndex(
          (d) => d.boardId === published.boardId || d.path === normPath,
        );
        if (existingIdx >= 0) state.deliverables[existingIdx] = deliverable;
        else state.deliverables.push(deliverable);
        endStep(
          sid,
          `已发布应用：${title}`,
          'worker.publish',
          true,
          `已核验并发布微应用 \`${normPath}\`。`,
          { kind: 'app', board_id: published.boardId, presentation_surface: 'micro_card' },
          { sourcePath },
        );
        const result = {
          ok: true,
          kind: 'app',
          presentation_surface: 'micro_card',
          deliverable_key: key,
          board_id: published.boardId,
          library_item_id: published.libraryItemId,
          slug: published.slug,
          title,
          path: normPath,
          ...(verification.warnings.length > 0 ? { warnings: [...verification.warnings] } : {}),
        };
        rememberIdempotentResult(idemKey, 'publish', result);
        return result;
      } catch (err) {
        purgeUnreferencedLibraryStoragePath(ctx.db, ctx.dataDir, pendingBundleStoragePath);
        if (
          err instanceof AiloraError &&
          (err.code === 'ERR_AUTH_FORBIDDEN' || err.code === 'ERR_POLICY_DENIED')
        ) {
          return pathPolicyDenialFromError('publish', err, sourcePath);
        }
        const msg = err instanceof Error ? err.message : 'Publish failed.';
        endStep(sid, `发布应用失败：${title}`, 'worker.publish', false, msg, {}, { sourcePath });
        return { ok: false, kind: 'app', error: msg };
      }
    },
  });
}

export function createDeliveryTools(toolsCtx: WorkerToolsContext): ToolSet {
  const {
    spec,
    ctx,
    state,
    authorizer,
    pathPolicyDenialFromError,
    policyDenialFromError,
    suspendForApproval,
    suspendForCheckpoint,
    endStep,
  } = toolsCtx;

  return {
    publish: createPublishTool(toolsCtx),

    update_plan: tool({
      description:
        'Maintain the user-facing todo checklist for this task, shown in Footprint. Optional for simple 1-2 step tasks (skip it and execute directly). For multi-step tasks (3+ steps, up to 100), MUST be called in the same step in parallel with your first substantive read/write/shell tool call — never burn a standalone step just to call update_plan. Keep it living as reality changes: revise the full ordered list with `steps` (preserve existing `id`s when possible), insert with `add_steps` (`after` accepts a step id/index/title), patch title/summary/status with `update_steps`, or drop obsolete steps with `remove_steps`. Steps can bind dependencies (`depends_on`), owning child run (`owner_run_id`), artifact references (`artifact_refs`) and parallel groups (`parallel_group`) for long-horizon/parallel work. Use `complete_current` / `advance_to` while working; statuses support pending, running, done, blocked, failed, skipped (at most one running). Never put internal cleanup or self-review in the plan; step titles describe what the user will receive.',
      inputSchema: z.object({
        steps: z
          .array(
            z.object({
              id: z.string().min(1).max(80).optional(),
              title: z.string().min(1).max(160),
              summary: z.string().max(1000).optional(),
              acceptance_criterion: z.string().max(500).optional(),
              depends_on: z.array(z.string().min(1).max(120)).max(20).optional(),
              owner_run_id: z.string().min(1).max(80).optional(),
              artifact_refs: z.array(z.string().min(1).max(120)).max(30).optional(),
              parallel_group: z.string().max(80).nullable().optional(),
              status: z
                .enum(['pending', 'running', 'in_progress', 'done', 'failed', 'blocked', 'skipped'])
                .optional(),
            }),
          )
          .min(1)
          .max(100)
          .optional(),
        add_steps: z
          .array(
            z.object({
              title: z.string().min(1).max(160),
              summary: z.string().max(1000).optional(),
              acceptance_criterion: z.string().max(500).optional(),
              depends_on: z.array(z.string().min(1).max(120)).max(20).optional(),
              owner_run_id: z.string().min(1).max(80).optional(),
              artifact_refs: z.array(z.string().min(1).max(120)).max(30).optional(),
              parallel_group: z.string().max(80).nullable().optional(),
              after: z.string().min(1).max(160).optional(),
            }),
          )
          .min(1)
          .max(100)
          .optional(),
        update_steps: z
          .array(
            z.object({
              step: z.string().min(1).max(160),
              title: z.string().min(1).max(160).optional(),
              summary: z.string().max(1000).optional(),
              acceptance_criterion: z.string().max(500).optional(),
              depends_on: z.array(z.string().min(1).max(120)).max(20).optional(),
              owner_run_id: z.string().min(1).max(80).optional(),
              artifact_refs: z.array(z.string().min(1).max(120)).max(30).optional(),
              parallel_group: z.string().max(80).nullable().optional(),
              status: z
                .enum(['pending', 'running', 'in_progress', 'done', 'failed', 'blocked', 'skipped'])
                .optional(),
            }),
          )
          .min(1)
          .max(100)
          .optional(),
        remove_steps: z.array(z.string().min(1).max(160)).min(1).max(100).optional(),
        advance_to: z.string().min(1).max(160).optional(),
        complete_current: z.boolean().optional(),
      }),
      execute: async ({
        steps,
        add_steps,
        update_steps,
        remove_steps,
        advance_to,
        complete_current,
      }) => {
        // Phase 4/5 single projection boundary: update_plan inputs are model output, so
        // title/summary/criterion/reference strings are canonicalized before persistence.
        const cleanPlanText = (value: string): string =>
          stripInlineMarkdownForPlainTitle(projectModelText(value, { stripXmlTags: true }));
        try {
          const res = applyWorkerPlanUpdate(ctx.db, {
            runId: spec.runId,
            workerId: ctx.workerId,
            input: {
              ...(steps !== undefined
                ? {
                    steps: steps.map((step) => ({
                      ...(step.id ? { id: step.id } : {}),
                      title: cleanPlanText(step.title),
                      ...(step.summary !== undefined
                        ? { summary: cleanPlanText(step.summary) }
                        : {}),
                      ...(step.acceptance_criterion !== undefined
                        ? { acceptance_criterion: cleanPlanText(step.acceptance_criterion) }
                        : {}),
                      ...(step.depends_on !== undefined ? { depends_on: step.depends_on } : {}),
                      ...(step.owner_run_id !== undefined
                        ? { owner_run_id: step.owner_run_id }
                        : {}),
                      ...(step.artifact_refs !== undefined
                        ? { artifact_refs: step.artifact_refs }
                        : {}),
                      ...(step.parallel_group !== undefined
                        ? { parallel_group: step.parallel_group }
                        : {}),
                      ...(step.status !== undefined
                        ? { status: step.status === 'in_progress' ? 'running' : step.status }
                        : {}),
                    })),
                  }
                : {}),
              ...(add_steps !== undefined
                ? {
                    add_steps: add_steps.map((step) => ({
                      title: cleanPlanText(step.title),
                      ...(step.summary !== undefined
                        ? { summary: cleanPlanText(step.summary) }
                        : {}),
                      ...(step.acceptance_criterion !== undefined
                        ? { acceptance_criterion: cleanPlanText(step.acceptance_criterion) }
                        : {}),
                      ...(step.depends_on !== undefined ? { depends_on: step.depends_on } : {}),
                      ...(step.owner_run_id !== undefined
                        ? { owner_run_id: step.owner_run_id }
                        : {}),
                      ...(step.artifact_refs !== undefined
                        ? { artifact_refs: step.artifact_refs }
                        : {}),
                      ...(step.parallel_group !== undefined
                        ? { parallel_group: step.parallel_group }
                        : {}),
                      ...(step.after !== undefined ? { after: cleanPlanText(step.after) } : {}),
                    })),
                  }
                : {}),
              ...(update_steps !== undefined
                ? {
                    update_steps: update_steps.map((step) => ({
                      step: cleanPlanText(step.step),
                      ...(step.title !== undefined ? { title: cleanPlanText(step.title) } : {}),
                      ...(step.summary !== undefined
                        ? { summary: cleanPlanText(step.summary) }
                        : {}),
                      ...(step.acceptance_criterion !== undefined
                        ? { acceptance_criterion: cleanPlanText(step.acceptance_criterion) }
                        : {}),
                      ...(step.depends_on !== undefined ? { depends_on: step.depends_on } : {}),
                      ...(step.owner_run_id !== undefined
                        ? { owner_run_id: step.owner_run_id }
                        : {}),
                      ...(step.artifact_refs !== undefined
                        ? { artifact_refs: step.artifact_refs }
                        : {}),
                      ...(step.parallel_group !== undefined
                        ? { parallel_group: step.parallel_group }
                        : {}),
                      ...(step.status !== undefined
                        ? { status: step.status === 'in_progress' ? 'running' : step.status }
                        : {}),
                    })),
                  }
                : {}),
              ...(remove_steps !== undefined
                ? { remove_steps: remove_steps.map(cleanPlanText) }
                : {}),
              ...(advance_to !== undefined ? { advance_to: cleanPlanText(advance_to) } : {}),
              ...(complete_current !== undefined ? { complete_current } : {}),
            },
          });
          ctx.deskBridge?.flushEvents();
          return {
            ok: true,
            plan_version: res.plan_version,
            steps: res.steps.map((s) => ({
              id: s.id,
              seq: s.seq + 1,
              title: s.title,
              status: s.status,
              ...(s.depends_on_json && s.depends_on_json !== '[]'
                ? { depends_on: JSON.parse(s.depends_on_json) }
                : {}),
              ...(s.owner_run_id ? { owner_run_id: s.owner_run_id } : {}),
              ...(s.artifact_refs_json && s.artifact_refs_json !== '[]'
                ? { artifact_refs: JSON.parse(s.artifact_refs_json) }
                : {}),
              ...(s.parallel_group ? { parallel_group: s.parallel_group } : {}),
            })),
          };
        } catch (err) {
          return {
            ok: false,
            error: err instanceof Error ? err.message : String(err),
          };
        }
      },
    }),

    request_human_checkpoint: tool({
      description:
        'Pause this task and ask the user for a genuine human decision (plan, direction, aesthetic choice, delivery approval, or spend intent) with concrete evidence. Always suspends the run until the user decides; never use it for routine confirmations, approvals, or to chat directly with the user.',
      inputSchema: z.object({
        checkpoint_key: z.string().min(1).max(80).optional(),
        kind: z.enum(['plan', 'direction', 'aesthetic', 'spend', 'delivery', 'custom']),
        title: z.string().min(1).max(120),
        prompt: z.string().min(1).max(1200),
        evidence: z
          .array(
            z.object({
              kind: z.enum(['file', 'image', 'video', 'audio', 'pdf', 'document', 'link', 'text']),
              title: z.string().min(1).max(240),
              library_item_id: z.string().min(1).max(120).optional(),
              path_ref: z.string().min(1).max(500).optional(),
              mime_type: z.string().min(1).max(160).optional(),
              bytes: z.number().int().nonnegative().optional(),
              width: z.number().int().positive().optional(),
              height: z.number().int().positive().optional(),
              duration_ms: z.number().int().nonnegative().optional(),
              note: z.string().max(1000).optional(),
              text: z.string().max(4000).optional(),
            }),
          )
          .max(12)
          .optional(),
        allow_comment: z.boolean().optional(),
        spend: z
          .object({
            amount: z.number().positive().optional(),
            currency: z.string().max(8).optional(),
            balance_text: z.string().max(240).optional(),
            quote_ref: z.string().max(240).optional(),
            target: z.string().max(240).optional(),
          })
          .optional(),
      }),
      execute: async (input) => {
        const normalized = normalizeWorkerCheckpointRequest(input, {
          db: ctx.db,
          dataDir: ctx.dataDir,
          workspaceSubdir: spec.workspaceSubdir,
          runId: spec.runId,
          ...(ctx.deskBridge ? { deskBridge: ctx.deskBridge } : {}),
        });
        if (!normalized.ok) {
          return { ok: false, error: normalized.error };
        }
        ctx.deskBridge?.flushEvents();
        return suspendForCheckpoint({ request: normalized.request });
      },
    }),

    commit_goal_changes: tool({
      description:
        'Commit file changes to the owning Goal versioned workspace through the atomic compare-and-swap boundary. Only exposed when this Run was bound to a Goal workspace. Commits to the bound Goal use its snapshot base_rev and require an active project handover or an exact approval for the target path. Committing to another active Goal requires a single write plus an exact approval or project handover covering `goal:<goal-id>:<relative-path>`; payments, hard deletes, and external sends are never allowed. On conflict nothing is overwritten and a structured diff is returned.',
      inputSchema: z.object({
        goal_id: z.string().min(1).max(128),
        base_rev: z.number().int().min(0),
        message_md: z.string().max(4000).optional(),
        idempotency_key: z.string().min(1).max(128).optional(),
        changes: z
          .array(
            z
              .object({
                path: z.string().min(1).max(400),
                op: z.enum(['write', 'delete']).default('write'),
                content: z.string().max(GOAL_WORKSPACE_HTTP_MAX_FILE_CHARS).optional(),
              })
              .strict(),
          )
          .min(1)
          .max(128),
      }),
      execute: async ({ goal_id, base_rev, message_md, idempotency_key, changes }) => {
        const boundGoalId =
          typeof spec.metadata?.['goal_id'] === 'string' ? spec.metadata['goal_id'] : null;
        if (!boundGoalId || boundGoalId !== goal_id) {
          const onlyChange = changes.length === 1 ? changes[0] : undefined;
          if (!onlyChange || onlyChange.op === 'delete' || onlyChange.content === undefined) {
            return {
              ok: false,
              error:
                'Committing to a non-bound Goal requires exactly one write change authorized by an exact goal:<goal-id>:<path> target',
            };
          }
          try {
            const authorized = authorizeGoalReversibleWrite({
              db: ctx.db,
              authorizer,
              goalId: goal_id,
              relativePath: onlyChange.path,
              useCase: 'worker_shell_exec',
              runId: spec.runId,
              ...(ctx.routineId ? { routineId: ctx.routineId } : {}),
              ...(ctx.permissionMode ? { permissionMode: ctx.permissionMode } : {}),
              impactSummary: `写入关注目标工作区 ${goal_id}：${onlyChange.path}`,
              scriptPreview: onlyChange.content.slice(0, 800),
              actor: 'worker:builtin',
            });
            const committed = commitGoalReversibleWrite({
              db: ctx.db,
              dataDir: ctx.dataDir,
              authorized,
              baseRev: base_rev,
              content: onlyChange.content,
              ...(message_md !== undefined ? { messageMd: message_md } : {}),
              ...(idempotency_key !== undefined ? { idempotencyKey: idempotency_key } : {}),
              runId: spec.runId,
              actor: 'worker:builtin',
            });
            if (committed.ok) {
              try {
                projectGoalWorkspaceToSharedDir(ctx.db, ctx.dataDir, { goalId: goal_id });
              } catch {
                // Best-effort projection refresh; CAS commit succeeded.
              }
            }
            return committed;
          } catch (err) {
            if (err instanceof AiloraError && err.code === 'ERR_APPROVAL_REQUIRED') {
              const approvalRequest = err.details?.['approval_request'];
              if (approvalRequest && typeof approvalRequest === 'object') {
                return suspendForApproval(approvalRequest as WorkerApprovalRequest);
              }
            }
            if (err instanceof AiloraError && err.code === 'ERR_POLICY_DENIED') {
              return policyDenialFromError('commit_goal_changes', err, {
                goal_id,
                relative_path: onlyChange.path,
              });
            }
            return {
              ok: false,
              error: err instanceof Error ? err.message : 'Goal reversible write failed',
              ...(err instanceof AiloraError ? { error_code: err.code } : {}),
            };
          }
        }
        // Bound Goal commits are anchored to the run snapshot base_rev, never a model-supplied
        // newer head after a concurrent writer advanced the workspace.
        const rawBoundBaseRev = spec.metadata?.['goal_base_rev'];
        let boundGoalBaseRev =
          typeof rawBoundBaseRev === 'number' &&
          Number.isSafeInteger(rawBoundBaseRev) &&
          rawBoundBaseRev >= 0
            ? rawBoundBaseRev
            : null;
        if (boundGoalBaseRev === null) {
          const runRow = ctx.db
            .prepare('SELECT goal_base_rev FROM runs WHERE id = ? AND goal_id = ?')
            .get(spec.runId, boundGoalId) as { goal_base_rev: number | null } | undefined;
          if (
            runRow &&
            typeof runRow.goal_base_rev === 'number' &&
            Number.isSafeInteger(runRow.goal_base_rev) &&
            runRow.goal_base_rev >= 0
          ) {
            boundGoalBaseRev = runRow.goal_base_rev;
          }
        }
        if (boundGoalBaseRev === null) {
          return {
            ok: false,
            error_code: 'ERR_VALIDATION',
            error: 'Bound Goal run is missing its snapshot base_rev',
          };
        }
        if (base_rev !== boundGoalBaseRev) {
          return {
            ok: false,
            error_code: 'ERR_VALIDATION',
            error: `Bound Goal commits must use the run snapshot base_rev ${boundGoalBaseRev}; received ${base_rev}`,
            goal_base_rev: boundGoalBaseRev,
            base_rev,
          };
        }
        try {
          const authorized = authorizeGoalWorkspaceCommit({
            db: ctx.db,
            authorizer,
            goalId: goal_id,
            changes: changes.map((change) => ({
              path: change.path,
              op: change.op,
              ...(change.content !== undefined ? { content: change.content } : {}),
            })),
            useCase: 'worker_shell_exec',
            runId: spec.runId,
            ...(ctx.routineId ? { routineId: ctx.routineId } : {}),
            ...(ctx.permissionMode ? { permissionMode: ctx.permissionMode } : {}),
            impactSummary: `提交关注目标工作区改动：${changes
              .slice(0, 3)
              .map((change) => change.path)
              .join('、')}${changes.length > 3 ? ` 等 ${changes.length} 个文件` : ''}`,
            scriptPreview: changes[0]?.content?.slice(0, 800),
            actor: 'worker:builtin',
          });
          const committed = commitGoalWorkspaceChanges({
            db: ctx.db,
            dataDir: ctx.dataDir,
            authorized,
            baseRev: boundGoalBaseRev,
            changes: changes.map((change) => ({
              path: change.path,
              op: change.op,
              ...(change.content !== undefined ? { content: change.content } : {}),
            })),
            ...(message_md !== undefined ? { messageMd: message_md } : {}),
            ...(idempotency_key !== undefined ? { idempotencyKey: idempotency_key } : {}),
            runId: spec.runId,
            actor: 'worker:builtin',
          });
          if (committed.ok) {
            try {
              projectGoalWorkspaceToSharedDir(ctx.db, ctx.dataDir, { goalId: goal_id });
            } catch {
              // Best-effort projection refresh; CAS commit succeeded.
            }
          }
          return committed;
        } catch (err) {
          if (err instanceof AiloraError && err.code === 'ERR_APPROVAL_REQUIRED') {
            const approvalRequest = err.details?.['approval_request'];
            if (approvalRequest && typeof approvalRequest === 'object') {
              return suspendForApproval(approvalRequest as WorkerApprovalRequest);
            }
          }
          if (err instanceof AiloraError && err.code === 'ERR_POLICY_DENIED') {
            return policyDenialFromError('commit_goal_changes', err, {
              goal_id,
              required_paths: changes.map((change) => change.path).slice(0, 32),
            });
          }
          return {
            ok: false,
            error: err instanceof Error ? err.message : 'Goal workspace commit failed',
            ...(err instanceof AiloraError ? { error_code: err.code } : {}),
          };
        }
      },
    }),

    finish: tool({
      description:
        TOOL_REGISTRY['finish']?.description ??
        'Complete the worker run and report private internal findings.',
      inputSchema: z.object({
        summary: z
          .string()
          .min(1)
          .max(WORKER_FINISH_SUMMARY_MAX_CHARS)
          .describe(
            'Thorough, evidence-backed private internal findings and conclusions for the main companion to synthesize naturally for the user.',
          ),
        internal_findings: z
          .string()
          .min(1)
          .max(WORKER_FINISH_INTERNAL_FINDINGS_MAX_CHARS)
          .optional()
          .describe(
            'Optional extended structured findings, citations, data tables, or caveats handed privately to the main companion.',
          ),
        deliverable_paths: z
          .array(z.string().min(1))
          .max(24)
          .optional()
          .describe(
            'Workspace-relative paths of final user-requested deliverable files for Collection; omit when no files were requested and never include scratch scripts, temp JSON, or raw downloads.',
          ),
        publish_boards: z
          .array(
            z
              .object({
                deliverable_key: z
                  .string()
                  .regex(/^[a-zA-Z0-9][a-zA-Z0-9_-]{0,47}$/)
                  .optional(),
                html_path: z.string().min(1).optional(),
                bundle_dir: z.string().min(1).optional(),
                title: z.string().min(1).max(60),
                summary: z.string().max(300),
                app_mode: z.enum(['static', 'interactive']).default('interactive'),
                app_icon: ToolAppIconSpecSchema.optional(),
              })
              .refine(
                (value) =>
                  Number(Boolean(value.html_path)) + Number(Boolean(value.bundle_dir)) === 1,
                {
                  message:
                    'publish_boards items require exactly one of html_path (micro_card) or bundle_dir (app_bundle)',
                },
              ),
          )
          .min(1)
          .max(8)
          .optional(),
      }),
      execute: async ({ summary, internal_findings, deliverable_paths, publish_boards }) => {
        const pendingBriefBefore = getBriefRevisionStatus(ctx.db, spec.runId);
        if (pendingBriefBefore.latest_version > 1 && pendingBriefBefore.pending) {
          return {
            ok: false,
            accepted: false,
            error: `任务要求已更新到第 ${pendingBriefBefore.latest_version} 版，尚未确认。请先按下一轮上下文中的最新要求核对产出，再重新调用 finish。`,
          };
        }
        const cleanSummary = projectModelText(summary, { stripXmlTags: true });
        const cleanInternalFindings =
          typeof internal_findings === 'string'
            ? projectModelText(internal_findings, { stripXmlTags: true })
            : '';
        const combinedFindings = (() => {
          if (!cleanInternalFindings) {
            return clipUntrustedText(cleanSummary, SUBAGENT_INTERNAL_FINDINGS_MAX_CHARS);
          }
          if (!cleanSummary || cleanInternalFindings.includes(cleanSummary)) {
            return clipUntrustedText(cleanInternalFindings, SUBAGENT_INTERNAL_FINDINGS_MAX_CHARS);
          }
          return clipUntrustedText(
            `${cleanSummary}\n\n${cleanInternalFindings}`,
            SUBAGENT_INTERNAL_FINDINGS_MAX_CHARS,
          );
        })();

        const boardRequests = [...(publish_boards ?? [])];
        if (spec.metadata?.['task_kind'] === 'interactive_app' && boardRequests.length === 0) {
          return {
            ok: false,
            error:
              'Interactive app tasks must build and publish at least one verified app via finish.publish_boards[] before finishing.',
          };
        }
        const publishedBoardPaths = new Set<string>();
        const publishedBoards: Array<{
          deliverable_key: string;
          board_id: string;
          library_item_id: string;
          title: string;
          html_path: string;
          presentation_surface?: 'micro_card' | 'app_bundle';
          warnings?: string[];
        }> = [];
        const failedBoards: Array<{
          deliverable_key: string;
          title: string;
          html_path: string;
          error: string;
        }> = [];

        if (boardRequests.length > 0) {
          const requestedKind = spec.metadata?.['task_kind'];
          if (requestedKind === 'document') {
            return {
              ok: false,
              error:
                'Document/essay tasks must save only clean Markdown/document files into Collection (收藏); do NOT create HTML files or publish apps.',
            };
          }
          if (!ctx.deskBridge) {
            return {
              ok: false,
              error: 'Desk bridge unavailable; cannot publish interactive app deliverables.',
            };
          }
          const desiredKeys = boardRequests.map((req, index) => {
            const raw =
              req.deliverable_key ?? (boardRequests.length === 1 ? 'app' : `app-${index + 1}`);
            return raw.trim() || `app-${index + 1}`;
          });
          const seenKeys = new Set<string>();
          for (let i = 0; i < boardRequests.length; i += 1) {
            const req = boardRequests[i]!;
            const key = desiredKeys[i]!;
            const sourcePath = req.html_path ?? req.bundle_dir ?? '';
            if (seenKeys.has(key)) {
              failedBoards.push({
                deliverable_key: key,
                title: req.title,
                html_path: sourcePath,
                error: `Duplicate deliverable_key "${key}" in publish_boards.`,
              });
              continue;
            }
            seenKeys.add(key);
            let pendingBundleStoragePath: string | null = null;
            try {
              const existingBoardId =
                typeof spec.metadata?.['existing_board_id'] === 'string' &&
                key === 'app' &&
                boardRequests.length === 1
                  ? spec.metadata['existing_board_id']
                  : undefined;
              if (req.bundle_dir) {
                let dirRes: ReturnType<typeof resolveWorkerFile>;
                try {
                  dirRes = resolveWorkerFile(ctx.dataDir, spec.workspaceSubdir, req.bundle_dir);
                } catch (err) {
                  if (
                    err instanceof AiloraError &&
                    (err.code === 'ERR_AUTH_FORBIDDEN' || err.code === 'ERR_POLICY_DENIED')
                  ) {
                    return pathPolicyDenialFromError('finish', err, req.bundle_dir);
                  }
                  throw err;
                }
                let bundleStat;
                try {
                  bundleStat = lstatSync(dirRes.absPath);
                } catch {
                  failedBoards.push({
                    deliverable_key: key,
                    title: req.title,
                    html_path: req.bundle_dir,
                    error: `Bundle directory "${req.bundle_dir}" not found.`,
                  });
                  continue;
                }
                if (bundleStat.isSymbolicLink() || !bundleStat.isDirectory()) {
                  failedBoards.push({
                    deliverable_key: key,
                    title: req.title,
                    html_path: req.bundle_dir,
                    error: `Bundle path "${req.bundle_dir}" must be a real directory (no symlink).`,
                  });
                  continue;
                }
                const scan = scanBundleDirectory(dirRes.absPath);
                if (!scan.ok || !scan.manifest || !scan.manifestJson) {
                  failedBoards.push({
                    deliverable_key: key,
                    title: req.title,
                    html_path: req.bundle_dir,
                    error: scan.errors.slice(0, 8).join('; ') || 'Bundle static validation failed.',
                  });
                  continue;
                }
                const stored = storeBundleDirectory(ctx.dataDir, dirRes.absPath, { scan });
                pendingBundleStoragePath = stored.storagePath;
                const verification = await verifyInteractiveAppBundle({
                  dataDir: ctx.dataDir,
                  storagePath: stored.storagePath,
                  manifestJson: stored.manifestJson,
                  runBrowserSmoke: true,
                  browserPort: ctx.browserSessionManager,
                  runId: spec.runId,
                });
                if (!verification.ok || !verification.verifiable) {
                  purgeUnreferencedLibraryStoragePath(
                    ctx.db,
                    ctx.dataDir,
                    pendingBundleStoragePath,
                  );
                  pendingBundleStoragePath = null;
                  failedBoards.push({
                    deliverable_key: key,
                    title: req.title,
                    html_path: req.bundle_dir,
                    error:
                      verification.errors.join('; ') ||
                      'Bundle verification unavailable or failed.',
                  });
                  continue;
                }
                const normPath = dirRes.relPosix.replace(/^\//, '');
                const prePublished = state.deliverables.find(
                  (d) => !d.isBoard && Boolean(d.libraryItemId) && d.path === normPath,
                );
                const published = ctx.deskBridge.publishBoard({
                  runId: spec.runId,
                  ...(existingBoardId ? { boardId: existingBoardId } : {}),
                  ...(prePublished?.libraryItemId
                    ? { entryLibraryItemId: prePublished.libraryItemId }
                    : {}),
                  deliverableKey: key,
                  title: req.title,
                  summary: req.summary,
                  appMode: req.app_mode,
                  ...(req.app_icon ? { appIcon: normalizeAppIconSpec(req.app_icon) } : {}),
                  presentationSurface: 'app_bundle',
                  html: '',
                  bundleStoragePath: stored.storagePath,
                  bundleManifestJson: stored.manifestJson,
                });
                pendingBundleStoragePath = null;
                publishedBoardPaths.add(req.bundle_dir);
                publishedBoardPaths.add(normPath);
                const existingIdx = state.deliverables.findIndex(
                  (d) => d.boardId === published.boardId || d.path === normPath,
                );
                const deliverable: WorkerDeliverable = {
                  path: normPath,
                  title: req.title,
                  artifactKind: 'html_preview',
                  mimeType: 'text/html',
                  bytes: stored.manifest.total_bytes,
                  isBoard: true,
                  boardId: published.boardId,
                  libraryItemId: published.libraryItemId,
                  presentationSurface: 'app_bundle',
                };
                if (existingIdx >= 0) state.deliverables[existingIdx] = deliverable;
                else state.deliverables.push(deliverable);
                publishedBoards.push({
                  deliverable_key: key,
                  board_id: published.boardId,
                  library_item_id: published.libraryItemId,
                  title: req.title,
                  html_path: req.bundle_dir,
                  presentation_surface: 'app_bundle',
                  ...(verification.warnings.length > 0
                    ? { warnings: [...verification.warnings] }
                    : {}),
                });
                continue;
              }
              if (!req.html_path) {
                failedBoards.push({
                  deliverable_key: key,
                  title: req.title,
                  html_path: sourcePath,
                  error: 'publish_boards item requires html_path or bundle_dir.',
                });
                continue;
              }
              let htmlRes: ReturnType<typeof resolveWorkerFile>;
              try {
                htmlRes = resolveWorkerFile(ctx.dataDir, spec.workspaceSubdir, req.html_path);
              } catch (err) {
                if (
                  err instanceof AiloraError &&
                  (err.code === 'ERR_AUTH_FORBIDDEN' || err.code === 'ERR_POLICY_DENIED')
                ) {
                  return pathPolicyDenialFromError('finish', err, req.html_path);
                }
                throw err;
              }
              if (!existsSync(htmlRes.absPath)) {
                failedBoards.push({
                  deliverable_key: key,
                  title: req.title,
                  html_path: req.html_path,
                  error: `Board HTML "${req.html_path}" not found.`,
                });
                continue;
              }
              const rawHtml = readFileSync(htmlRes.absPath, 'utf8');
              const alreadySmokeVerified = hasValidHostHtmlSmokeReceiptForHtml(
                ctx.db,
                spec.runId,
                rawHtml,
              );
              const verification = await verifyInteractiveAppHtml(rawHtml, {
                runBrowserSmoke: !alreadySmokeVerified,
                browserPort: ctx.browserSessionManager,
                runId: spec.runId,
              });
              if (!verification.ok || !verification.verifiable) {
                failedBoards.push({
                  deliverable_key: key,
                  title: req.title,
                  html_path: req.html_path,
                  error:
                    verification.errors.join('; ') || 'Browser verification unavailable or failed.',
                });
                continue;
              }
              if (verification.smokeTestedInBrowser) {
                recordHostHtmlSmokeReceipt(ctx.db, spec.runId, {
                  rawHtml,
                  sanitizedHtml: sanitizeBoardHtml(rawHtml),
                });
              }
              const normPath = htmlRes.relPosix.replace(/^\//, '');
              const prePublished = state.deliverables.find(
                (d) => !d.isBoard && Boolean(d.libraryItemId) && d.path === normPath,
              );
              const published = ctx.deskBridge.publishBoard({
                runId: spec.runId,
                ...(existingBoardId ? { boardId: existingBoardId } : {}),
                ...(prePublished?.libraryItemId
                  ? { entryLibraryItemId: prePublished.libraryItemId }
                  : {}),
                deliverableKey: key,
                title: req.title,
                summary: req.summary,
                appMode: req.app_mode,
                ...(req.app_icon ? { appIcon: normalizeAppIconSpec(req.app_icon) } : {}),
                presentationSurface: 'micro_card',
                html: sanitizeBoardHtml(rawHtml),
              });
              publishedBoardPaths.add(req.html_path);
              publishedBoardPaths.add(normPath);
              const existingIdx = state.deliverables.findIndex(
                (d) => d.boardId === published.boardId || d.path === normPath,
              );
              const deliverable: WorkerDeliverable = {
                path: normPath,
                title: req.title,
                artifactKind: 'html_preview',
                mimeType: 'text/html',
                bytes: Buffer.byteLength(rawHtml, 'utf8'),
                isBoard: true,
                boardId: published.boardId,
                libraryItemId: published.libraryItemId,
                presentationSurface: 'micro_card',
              };
              if (existingIdx >= 0) state.deliverables[existingIdx] = deliverable;
              else state.deliverables.push(deliverable);
              publishedBoards.push({
                deliverable_key: key,
                board_id: published.boardId,
                library_item_id: published.libraryItemId,
                title: req.title,
                html_path: req.html_path,
                presentation_surface: 'micro_card',
                ...(verification.warnings.length > 0
                  ? { warnings: [...verification.warnings] }
                  : {}),
              });
            } catch (err) {
              purgeUnreferencedLibraryStoragePath(ctx.db, ctx.dataDir, pendingBundleStoragePath);
              if (
                err instanceof AiloraError &&
                (err.code === 'ERR_AUTH_FORBIDDEN' || err.code === 'ERR_POLICY_DENIED')
              ) {
                return pathPolicyDenialFromError('finish', err, sourcePath);
              }
              failedBoards.push({
                deliverable_key: key,
                title: req.title,
                html_path: sourcePath,
                error: err instanceof Error ? err.message : 'Publish failed.',
              });
            }
          }
          ctx.deskBridge.flushEvents();
          if (failedBoards.length > 0) {
            return {
              ok: false,
              accepted: false,
              partial: publishedBoards.length > 0,
              published_boards: publishedBoards,
              failed_boards: failedBoards,
              error: `${failedBoards.length} of ${boardRequests.length} app(s) failed verification/publish: ${failedBoards
                .map((b) => `${b.title}: ${b.error}`)
                .join('; ')}`,
            };
          }
        }

        if (deliverable_paths && ctx.deskBridge) {
          const allFinishBasenames = new Set(
            deliverable_paths.map((p) => p.replace(/\\/g, '/').split('/').at(-1) ?? p),
          );
          const usedFinishTitles = new Set(state.deliverables.map((d) => d.title));
          const chosenFinishTitles = new Map<string, string>();
          for (const relPath of deliverable_paths) {
            const normRequested = relPath.replace(/\\/g, '/').replace(/^\/+/, '');
            if (isInternalDeliverablePath(relPath) || isInternalDeliverablePath(normRequested))
              continue;
            if (publishedBoardPaths.has(relPath) || publishedBoardPaths.has(normRequested))
              continue;
            let resolved: ReturnType<typeof resolveWorkerFile>;
            try {
              resolved = resolveWorkerFile(ctx.dataDir, spec.workspaceSubdir, relPath);
            } catch (err) {
              if (
                err instanceof AiloraError &&
                (err.code === 'ERR_AUTH_FORBIDDEN' || err.code === 'ERR_POLICY_DENIED')
              ) {
                return pathPolicyDenialFromError('finish', err, relPath);
              }
              throw err;
            }
            if (!existsSync(resolved.absPath) || !statSync(resolved.absPath).isFile()) continue;
            const normRel = resolved.relPosix.replace(/^\//, '');
            if (isInternalDeliverablePath(normRel, { workspaceSubdir: spec.workspaceSubdir }))
              continue;
            if (
              state.deliverables.some(
                (d) => Boolean(d.libraryItemId) && (d.path === relPath || d.path === normRel),
              )
            ) {
              continue;
            }
            const bytes = readFileSync(resolved.absPath);
            const mime = guessMimeType(resolved.absPath);
            const kind = mime.includes('html')
              ? 'html_preview'
              : mime.includes('markdown') || resolved.absPath.endsWith('.md')
                ? 'markdown'
                : mime.startsWith('image/') || mime.startsWith('video/')
                  ? 'media'
                  : 'file';
            const markdownText = kind === 'markdown' ? bytes.toString('utf8') : '';
            const preferredTitle = derivePublishedCollectionTitle(
              normRel,
              markdownText,
              undefined,
              kind,
            );
            const baseName = normRel.split('/').at(-1) ?? normRel;
            const titleCollidesWithSibling =
              baseName !== preferredTitle &&
              allFinishBasenames.has(preferredTitle) &&
              !chosenFinishTitles.has(preferredTitle);
            let deliverableTitle = preferredTitle;
            if (usedFinishTitles.has(deliverableTitle) || titleCollidesWithSibling) {
              deliverableTitle =
                kind === 'markdown' && /^readme(?:\.|$)/i.test(baseName)
                  ? baseName.replace(/\.(?:md|markdown)$/i, '')
                  : baseName;
            }
            if (usedFinishTitles.has(deliverableTitle)) {
              let suffix = 2;
              while (usedFinishTitles.has(`${deliverableTitle} (${suffix})`)) suffix += 1;
              deliverableTitle = `${deliverableTitle} (${suffix})`;
            }
            usedFinishTitles.add(deliverableTitle);
            chosenFinishTitles.set(deliverableTitle, normRel);
            const pub = ctx.deskBridge.publishLibraryItem({
              runId: spec.runId,
              title: deliverableTitle,
              artifactKind: kind,
              mimeType: mime,
              bytes,
              tags: ['worker_deliverable'],
              sourcePath: normRel,
            });
            const deliverable: WorkerDeliverable = {
              path: normRel,
              title: deliverableTitle,
              artifactKind: kind,
              mimeType: mime,
              bytes: bytes.byteLength,
              libraryItemId: pub.libraryItemId,
            };
            const existingIndex = state.deliverables.findIndex((d) => d.path === normRel);
            if (existingIndex >= 0) {
              state.deliverables[existingIndex] = deliverable;
            } else {
              state.deliverables.push(deliverable);
            }
          }
          ctx.deskBridge.flushEvents();
        }

        const pendingBriefAfter = getBriefRevisionStatus(ctx.db, spec.runId);
        if (pendingBriefAfter.latest_version > 1 && pendingBriefAfter.pending) {
          return {
            ok: false,
            accepted: false,
            error: `任务要求已更新到第 ${pendingBriefAfter.latest_version} 版，尚未确认。请先按下一轮上下文中的最新要求核对产出，再重新调用 finish。`,
          };
        }
        state.finishSummary = combinedFindings || cleanSummary;
        state.finishAccepted = true;
        withImmediateTx(ctx.db, () => {
          appendAuditLog(ctx.db, {
            actor: 'worker:builtin',
            plane: 'capabilities',
            action: 'worker.finish',
            targetRef: spec.runId,
            metadata: { deliverables: state.deliverables.length },
          });
        });
        endStep(
          undefined,
          `整理并核验成果`,
          'worker.finish',
          true,
          (combinedFindings || cleanSummary).slice(0, 4_000),
          { deliverables: state.deliverables.length },
          { summary: (combinedFindings || cleanSummary).slice(0, 60) },
        );
        return {
          ok: true,
          accepted: true,
          published_boards: publishedBoards,
          deliverables: state.deliverables
            .filter((d) => !d.isBoard)
            .map((d) => ({
              title: d.title,
              path: d.path.startsWith(`tasks/${spec.runId}/`)
                ? d.path.slice(`tasks/${spec.runId}/`.length)
                : d.path,
              board_id: d.boardId,
              library_item_id: d.libraryItemId,
            })),
        };
      },
    }),
  };
}

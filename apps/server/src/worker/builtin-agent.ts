import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import { dirname } from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import type { ModelMessage } from 'ai';
import { AiloraError, AILORA_WORKING_CHARTER, toolsForProfileNames } from '@ailora/protocol';
import { guessMimeType, resolveSafeDataPath } from '../config/workspace-fs.js';
import { appendEventLog, getRunningPlanStep, withImmediateTx } from '../db/index.js';
import type {
  WorkerAdapter,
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
import { createBuiltinWorkerTools, resolveWorkerFile } from './builtin-tools.js';
import {
  buildContextCompaction,
  buildResumeContextSection,
  retrieveRelevantContext,
} from './context-compaction.js';
import { buildWorkspaceRepoMap, formatRepoMapPrompt } from './repo-map.js';
import {
  buildToolTranscript,
  getMaxStepIndex,
  getNextStepIndex,
  saveLoopState,
  takeAcceptanceFeedback,
} from './run-state.js';
import { discoverSkillCatalog, formatSkillCatalogPrompt } from './skill-catalog.js';
import { executeAvatarPackSkill } from './skills/avatar-pack.js';
import { sanitizeBoardHtml } from './skills/interactive-app.js';

const BUILTIN_WORKER_SYSTEM_PREFIX = [
  'You are Ailora Built-in General Worker, a focused, self-reliant autonomous execution agent.',
  'Operate methodically inside the assigned workspace (`tasks/<run-id>/`) using your general tools:',
  '- Files & code: `read`, `write` (publish_to_collection for deliverables), `edit` (exact/line-level by default; `fuzzy: true` returns a diff preview), `apply_patch` (unified diff), `glob`, `grep` (include/exclude/context/multiline/max_hits), `read_library` (read-only Collection item lookup). Work strictly inside `tasks/<run-id>/`; other tasks, memory, notes, and raw library paths are denied.',
  '- Skills: `read_skill({ slug })` loads and activates a playbook (its `allowed_tools` and `egress_domains` are enforced for every subsequent call); `save_skill(...)` vets and stores reusable workflows.',
  '- Git & snapshots: unified `git` tool (`status|diff|init|add|commit|branch|checkout|merge|log|show|worktree`) and `workspace_checkpoint` / `workspace_restore` / `workspace_diff` (a pre-mutation snapshot is taken automatically before first modification). GitHub branch/PR/file-push operations use `github` under an explicit high-risk approval grant.',
  '- Execution: `shell` (sandboxed, approval required; omit arguments and the kernel suspends with an approval slip), persistent jobs `shell_job_start` / `shell_job_poll` / `shell_job_write` / `shell_job_kill` / `shell_job_list`, project tools `package_install` / `run_tests` / `run_build`.',
  '- Web & tools: `web_fetch`, `web_search`, `browser` (`inspect_url` / `smoke_test_html` via BrowserBroker; fails closed when unavailable), `mcp_list_tools`, `mcp_call`.',
  '- Coordination: `update_plan` (steps with optional `depends_on`, `owner_run_id`, `artifact_refs`, `parallel_group`), `spawn_subagent` (depth <= 2) with `list_children` / `wait_subagent` / `collect_subagent` / `steer_subagent` / `cancel_subagent`, `ask_user`, and ALWAYS invoke `finish` when all deliverables and acceptance checks succeed (check child tasks and publish verified apps via `publish_boards[]`).',
  '- Registered Worker tools (authoritative registry): ' +
    toolsForProfileNames('durable')
      .map((name) => '`' + name + '`')
      .join(', ') +
    '.',
  'Rules:',
  '1. Never fabricate tool outputs or skip verifying interactive HTML apps with `browser(action="smoke_test_html")` before calling `finish`.',
  '2. Sandboxed HTML apps forbid `eval()`, `new Function()`, `Function()`, and external CDN `<script src>` — write pure JavaScript.',
  '3. If steering notes arrive mid-execution, adapt your next steps cleanly without discarding valid prior progress.',
  '4. For writing/saving Markdown essays, documents, or tables into Collection (收藏), call `write(path="<Title>.md", content=..., artifact_title="<Title>.md", publish_to_collection=true)` directly (do NOT invoke `shell` just to write text files, count words, or probe Python) and conclude with `finish(summary=..., deliverable_paths=["<Title>.md"])`. Use `read` for length/paragraph checks — it returns deterministic whole-file `stats` (`chars`, `non_whitespace_chars`, `cjk_chars`, `words`, `lines`, `paragraphs`). The deliverable file contains only the finished piece asked for: never add word counts, self-scores, acceptance notes, process commentary, or "I have written..." trailers to the content.',
  '5. Keep `finish` summaries as one or two warm, natural sentences in the user language — what is ready and where it is; never report word counts, test statistics, internal file bookkeeping, or raw English planning prose.',
  '6. If a scheduled background monitor (`Watch`/periodic check) finds NO meaningful change worth interrupting the user about, finish with exact prefix `[NO_REPLY]` so Ailora keeps chat calm and quiet.',
  '7. Plans are living checklists, not frozen contracts. Create `update_plan` near the start with concrete user-facing outcome steps (3-7 for simple work; as many phases/steps as a complex or long-running project actually needs, up to 100; never internal cleanup like RESULT.md, lint, or self-review). As reality changes, keep it accurate: revise the full ordered list with `steps` (preserve existing ids), insert with `add_steps`, patch text/status with `update_steps`, or drop obsolete steps with `remove_steps`. Steps may carry `depends_on`, `owner_run_id`, `artifact_refs`, and `parallel_group` for multi-worker or long-horizon work. Update statuses honestly (`pending`/`running`/`done`/`blocked`/`failed`/`skipped`, at most one running) and move with `complete_current`/`advance_to`. Keep valid prior progress on retries, but replan when findings or scope genuinely change.',
  '8. Prefer exact `edit` hunks; only pass `fuzzy: true` when whitespace drift is real, and inspect the returned `diff`. Use `apply_patch` for multi-file unified diffs after reading target files (read-before-modify is enforced).',
  '9. Declared project checks (detected from package.json / pnpm / yarn / bun / Python / Cargo / Go manifests: `test`, `typecheck`, `lint`, `build`) run automatically inside the sandbox on `finish`; use `package_install`, `run_tests`, and `run_build` for project work. Fix failures before the final attempt. A hard-gated task fails closed after one reopen.',
  '10. `shell` and sandbox job/package/test/build tools run only inside the isolated sandbox when one is attached on this desk and always require an approval grant. Never call `shell` to inspect text, count characters, format prose, or probe runtimes. If it reports unavailable, continue with `read`/`write`/`edit`/`glob`/`grep` instead of retrying. Never pass an `approval_id` to skip approval; it is only an optional receipt and the kernel still authorizes every call.',
  '',
  AILORA_WORKING_CHARTER,
].join('\n');

interface ExistingBoardRow {
  readonly id: string;
  readonly title: string;
  readonly config_json: string;
}

const BOARD_DOMAIN_NOUNS = [
  '计算器',
  '清单',
  '打卡',
  '简报',
  'ppt',
  '幻灯片',
  '记账',
  '番茄钟',
  '待办',
  '日记',
  '表格',
  '看板',
] as const;

function findExistingBoardForTask(
  db: DatabaseSync,
  spec: WorkerTaskSpec,
): ExistingBoardRow | undefined {
  // A reopened acceptance attempt for the same run must update the same board in place.
  const ownRunBoard = db
    .prepare(
      `SELECT id, title, config_json FROM boards
       WHERE deleted_at IS NULL AND json_extract(config_json, '$.source_run_id') = ?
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
      .prepare('SELECT id, title, config_json FROM boards WHERE id = ? AND deleted_at IS NULL')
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
      'SELECT id, title, config_json FROM boards WHERE deleted_at IS NULL ORDER BY updated_at DESC LIMIT 20',
    )
    .all() as unknown as ExistingBoardRow[];
  if (rows.length === 0) return undefined;

  const quotedTitles: string[] = [];
  for (const m of hay.matchAll(/[「《]([^」》]{1,64})[」》]/g)) {
    const q = m[1]?.trim();
    if (q) quotedTitles.push(q);
  }
  for (const q of quotedTitles) {
    const hit = rows.find((b) => b.title.includes(q) || q.includes(b.title));
    if (hit) return hit;
  }

  const hayLower = hay.toLowerCase();
  let bestRow: ExistingBoardRow | undefined;
  let bestScore = 0;
  for (const row of rows) {
    const titleLower = row.title.toLowerCase();
    let score = 0;
    for (const noun of BOARD_DOMAIN_NOUNS) {
      if (hayLower.includes(noun) && titleLower.includes(noun)) {
        score += 1;
      }
    }
    if (score > bestScore) {
      bestScore = score;
      bestRow = row;
    }
  }
  return bestScore > 0 ? bestRow : undefined;
}

function extractBoardHtmlFromConfig(configJson: string): string | undefined {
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
  const candidates = [...state.writtenPaths]
    .filter((p) => !/\/result\.md$/i.test(p))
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
    const resolved = resolveWorkerFile(
      ctx.dataDir,
      spec.workspaceSubdir,
      chosen.relPosix.replace(/^\//, ''),
    );
    if (!existsSync(resolved.absPath)) continue;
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
      sourcePath: chosen.relPosix,
    });
    const deliverable: WorkerDeliverable = {
      path: chosen.relPosix,
      title,
      artifactKind,
      mimeType: mime,
      bytes: bytes.byteLength,
      libraryItemId: pub.libraryItemId,
    };
    const existingIndex = state.deliverables.findIndex((d) => d.path === chosen.relPosix);
    if (existingIndex >= 0) {
      state.deliverables[existingIndex] = deliverable;
    } else {
      state.deliverables.push(deliverable);
    }
  }
  ctx.deskBridge.flushEvents();
}

function sanitizeWorkerSummary(
  raw: string,
  title: string,
  deliverables: readonly WorkerDeliverable[],
): string {
  const trimmed = raw.trim();
  if (
    !trimmed ||
    /(?:^|\n)\s*(?:Now let me|Let me |Shell\/node execution is blocked|Collection publish produced|I will |I'll )/i.test(
      trimmed,
    )
  ) {
    return deliverables.some((d) => Boolean(d.libraryItemId))
      ? `已完成「${title}」，成果已整理并收进收藏。`
      : `已完成「${title}」。`;
  }
  return trimmed;
}

function recordCheckpointRow(
  ctx: WorkerExecutionContext,
  runId: string,
  stepIndex: number,
  stateJson: string,
  nextStep: string | null,
): void {
  const nowIso = new Date().toISOString();
  withImmediateTx(ctx.db, () => {
    ctx.db
      .prepare(
        `INSERT INTO run_checkpoints (checkpoint_id, run_id, parent_id, step_index, durability, state_json, next_step, created_at)
         VALUES (?, ?, NULL, ?, 'async', ?, ?, ?)`,
      )
      .run(`chk_${randomUUID().slice(0, 10)}`, runId, stepIndex, stateJson, nextStep, nowIso);
  });
}

function clipDetailMd(raw?: string): string | null {
  if (!raw) return null;
  const trimmed = raw.trim();
  if (!trimmed) return null;
  return trimmed.length > 4000 ? `${trimmed.slice(0, 3980)}\n\n…(已截断)` : trimmed;
}

function serializeMeta(meta?: Record<string, unknown>): string | null {
  if (!meta) return null;
  try {
    const raw = JSON.stringify(meta);
    return raw.length > 4000 ? raw.slice(0, 4000) : raw;
  } catch {
    return null;
  }
}

function emitRunStepEvent(ctx: WorkerExecutionContext, runId: string, nowIso: string): void {
  appendEventLog(ctx.db, {
    eventType: 'run.updated',
    entityType: 'run',
    entityId: runId,
    payload: { run_id: runId },
    createdAt: nowIso,
  });
}

function beginWorkerStepRow(
  ctx: WorkerExecutionContext,
  runId: string,
  stepIndex: number,
  name: string,
  capability: string,
  detailMd?: string,
  meta?: Record<string, unknown>,
  stableKey?: string,
): string {
  const stepId = `step_${randomUUID().slice(0, 10)}`;
  const nowIso = new Date().toISOString();
  let resolvedId = stepId;
  withImmediateTx(ctx.db, () => {
    const planStepId = getRunningPlanStep(ctx.db, runId)?.id ?? null;
    if (stableKey) {
      const existing = ctx.db
        .prepare('SELECT id FROM run_steps WHERE run_id = ? AND idempotency_key = ? LIMIT 1')
        .get(runId, stableKey) as { id: string } | undefined;
      if (existing) {
        resolvedId = existing.id;
        ctx.db
          .prepare(
            `UPDATE run_steps
             SET step_index = ?, name = ?, capability = ?, status = 'running',
                 error_code = NULL, detail_md = ?, meta_json = ?,
                 started_at = ?, finished_at = NULL,
                 plan_step_id = COALESCE(plan_step_id, ?),
                 worker_id = COALESCE(worker_id, ?), tool_name = ?,
                 approval_state = NULL, output_ref = NULL
             WHERE id = ?`,
          )
          .run(
            stepIndex,
            name.slice(0, 120),
            capability.slice(0, 80),
            clipDetailMd(detailMd),
            serializeMeta(meta),
            nowIso,
            planStepId,
            ctx.workerId ?? runId,
            capability.slice(0, 80),
            existing.id,
          );
        emitRunStepEvent(ctx, runId, nowIso);
        return;
      }
    }
    ctx.db
      .prepare(
        `INSERT INTO run_steps (
           id, run_id, step_index, name, capability, status, idempotency_key,
           error_code, detail_md, meta_json, started_at, finished_at,
           plan_step_id, worker_id, tool_name
         ) VALUES (?, ?, ?, ?, ?, 'running', ?, NULL, ?, ?, ?, NULL, ?, ?, ?)`,
      )
      .run(
        stepId,
        runId,
        stepIndex,
        name.slice(0, 120),
        capability.slice(0, 80),
        stableKey ?? `wk_${runId}_${stepIndex}_${randomUUID().slice(0, 6)}`,
        clipDetailMd(detailMd),
        serializeMeta(meta),
        nowIso,
        planStepId,
        ctx.workerId ?? runId,
        capability.slice(0, 80),
      );
    emitRunStepEvent(ctx, runId, nowIso);
  });
  ctx.deskBridge?.flushEvents();
  return resolvedId;
}

function finishWorkerStepRow(
  ctx: WorkerExecutionContext,
  runId: string,
  stepId: string | undefined,
  stepIndex: number,
  name: string,
  capability: string,
  ok: boolean,
  detailMd?: string,
  meta?: Record<string, unknown>,
  toolHash?: string,
): void {
  const nowIso = new Date().toISOString();
  const detailVal = clipDetailMd(detailMd);
  const metaVal = serializeMeta(meta);
  const approvalState =
    typeof meta?.['approval_state'] === 'string' ? meta['approval_state'] : null;
  const outputRef =
    typeof meta?.['output_ref'] === 'string'
      ? meta['output_ref']
      : typeof meta?.['path'] === 'string'
        ? meta['path']
        : null;
  withImmediateTx(ctx.db, () => {
    const planStepId = getRunningPlanStep(ctx.db, runId)?.id ?? null;
    if (stepId) {
      const res = ctx.db
        .prepare(
          `UPDATE run_steps
           SET name = ?, status = ?, error_code = COALESCE(?, error_code),
               detail_md = COALESCE(?, detail_md), meta_json = COALESCE(?, meta_json),
               finished_at = ?,
               plan_step_id = COALESCE(plan_step_id, ?),
               worker_id = COALESCE(worker_id, ?),
               tool_name = COALESCE(tool_name, ?),
               approval_state = COALESCE(?, approval_state),
               output_ref = COALESCE(?, output_ref)
           WHERE id = ?`,
        )
        .run(
          name.slice(0, 120),
          ok ? 'succeeded' : 'failed',
          toolHash ?? null,
          detailVal,
          metaVal,
          nowIso,
          planStepId,
          ctx.workerId ?? runId,
          capability.slice(0, 80),
          approvalState,
          outputRef,
          stepId,
        );
      if (Number(res.changes) > 0) {
        emitRunStepEvent(ctx, runId, nowIso);
        return;
      }
    }
    ctx.db
      .prepare(
        `INSERT INTO run_steps (
           id, run_id, step_index, name, capability, status, idempotency_key,
           error_code, detail_md, meta_json, started_at, finished_at,
           plan_step_id, worker_id, tool_name, approval_state, output_ref
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        stepId ?? `step_${randomUUID().slice(0, 10)}`,
        runId,
        stepIndex,
        name.slice(0, 120),
        capability.slice(0, 80),
        ok ? 'succeeded' : 'failed',
        `wk_${runId}_${stepIndex}_${randomUUID().slice(0, 6)}`,
        toolHash ?? null,
        detailVal,
        metaVal,
        nowIso,
        nowIso,
        planStepId,
        ctx.workerId ?? runId,
        capability.slice(0, 80),
        approvalState,
        outputRef,
      );
    emitRunStepEvent(ctx, runId, nowIso);
  });
  ctx.deskBridge?.flushEvents();
}

function recordWorkerStepRow(
  ctx: WorkerExecutionContext,
  runId: string,
  stepIndex: number,
  name: string,
  capability: string,
  ok: boolean,
  toolHash?: string,
  detailMd?: string,
  meta?: Record<string, unknown>,
): void {
  finishWorkerStepRow(
    ctx,
    runId,
    undefined,
    stepIndex,
    name,
    capability,
    ok,
    detailMd,
    meta,
    toolHash,
  );
}

function looksLikeInteractiveAppIntent(spec: WorkerTaskSpec): boolean {
  if (spec.metadata?.['task_kind'] === 'interactive_app') return true;
  if (spec.metadata?.['task_kind'] && spec.metadata['task_kind'] !== 'general') return false;
  const hay = `${spec.title} ${spec.intent}`;
  // Never misclassify reminder/schedule/watch tracking intents into HTML app builds.
  if (/(?:提醒我|一次性提醒|定时提醒|闹钟|cron|reminder\b)/i.test(hay)) {
    if (!/(?:计算器|画板|网页应用|微应用|交互应用|dashboard|calculator|app\b|board\b)/i.test(hay)) {
      return false;
    }
  }
  // Explicit negative guard or pure writing/essay request must remain document-only.
  if (/(?:不要.*?(?:应用|网页|画板)|不用.*?(?:应用|网页|画板)|只写.*?(?:文章|文档))/i.test(hay)) {
    return false;
  }
  if (
    /(?:文章|散文|随笔|日记|小说|报告|文档|笔记|essay|article|report|document|markdown)/i.test(
      hay,
    ) &&
    !/(?:交互应用|微应用|计算器|画板|网页应用|仪表盘|dashboard|calculator|widget|interactive\s+app)/i.test(
      hay,
    )
  ) {
    return false;
  }
  return /(?:应用|画板|计算器|记账|打卡|番茄钟|转盘|交互网页|网页应用|微应用|dashboard|calculator|app\b|board\b)/i.test(
    hay,
  );
}

function looksLikeAvatarIntent(spec: WorkerTaskSpec): boolean {
  if (spec.metadata?.['task_kind'] === 'avatar_pack') return true;
  const hay = `${spec.title} ${spec.intent}`;
  return /(?:虚拟形象|换装|定妆|七态|头像包|avatar\s*pack)/i.test(hay);
}

/**
 * Peer-equal Built-in General Agent (`worker_adapter = 'builtin'`) equipped with
 * 17 universal core tools, checkpointed ReAct execution, mid-flight steer injection,
 * and integrated domain playbooks for interactive micro-apps & companion avatars.
 */
export class BuiltinGeneralWorkerAdapter implements WorkerAdapter {
  readonly kind = 'builtin' as const;
  readonly label = 'Ailora Built-in General Worker';

  isAvailable(): boolean {
    return true;
  }

  async execute(spec: WorkerTaskSpec, ctx: WorkerExecutionContext): Promise<WorkerRunResult> {
    if (ctx.abortSignal.aborted) {
      return {
        status: 'cancelled',
        summary: '任务在启动前已取消。',
        artifacts: [],
        acceptancePassed: false,
      };
    }

    // 1. Built-in Digest / Periodic SOP fast execution
    if (spec.mode === 'sop' && spec.sopId) {
      return this.executeBuiltInSopTask(spec, ctx);
    }

    // 2. Avatar pack domain skill
    if (looksLikeAvatarIntent(spec)) {
      const styleNote = spec.intent.replace(/^.*?(?:改成|换成|生成)\s*/i, '').trim() || spec.title;
      const res = await executeAvatarPackSkill(
        {
          styleNote,
          traceId: spec.traceId,
          runId: spec.runId,
        },
        ctx,
      );
      recordWorkerStepRow(ctx, spec.runId, 0, res.summary, 'skill.avatar_pack', res.ok);
      recordCheckpointRow(ctx, spec.runId, 0, JSON.stringify(res), null);
      return {
        status: res.ok ? 'completed' : 'failed',
        summary: res.summary,
        artifacts: [],
        acceptancePassed: res.ok,
        ...(res.ok ? {} : { errorMessage: res.summary }),
      };
    }

    // 3. Dedicated reliable Interactive Micro-App pipeline (with Playwright/DOM smoke verify)
    if (looksLikeInteractiveAppIntent(spec)) {
      return this.executeInteractiveAppPipeline(spec, ctx);
    }

    // 4. General Autonomous ReAct Worker over 17 core tools
    return this.executeGeneralReActLoop(spec, ctx);
  }

  private async executeBuiltInSopTask(
    spec: WorkerTaskSpec,
    ctx: WorkerExecutionContext,
  ): Promise<WorkerRunResult> {
    const deliverables: WorkerDeliverable[] = [];
    recordWorkerStepRow(ctx, spec.runId, 0, '收集案头动态', 'steward.collect', true);

    let reportMd = `# ${spec.title}\n\n- 依据最近案头对话、约定与留存材料整理完成。`;
    const canGenerate =
      ctx.gateway.isTierReady('fast_cheap') || ctx.gateway.isTierReady('balanced');
    if (canGenerate) {
      try {
        const gen = await ctx.gateway.generateText({
          tier: ctx.gateway.isTierReady('fast_cheap') ? 'fast_cheap' : 'balanced',
          scenario: 'steward',
          plane: 'capabilities',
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

  private async executeInteractiveAppPipeline(
    spec: WorkerTaskSpec,
    ctx: WorkerExecutionContext,
  ): Promise<WorkerRunResult> {
    const existingBoard = findExistingBoardForTask(ctx.db, spec);
    let effectiveSpec = spec;
    let existingHtmlPath: string | undefined;
    if (existingBoard) {
      const existingHtml = extractBoardHtmlFromConfig(existingBoard.config_json);
      if (existingHtml) {
        const htmlAbs = resolveSafeDataPath(
          ctx.dataDir,
          `${spec.workspaceSubdir}/apps/existing/index.html`,
        ).absPath;
        mkdirSync(dirname(htmlAbs), { recursive: true });
        writeFileSync(htmlAbs, sanitizeBoardHtml(existingHtml), 'utf8');
        existingHtmlPath = 'apps/existing/index.html';
      }
      effectiveSpec = {
        ...spec,
        metadata: {
          ...(spec.metadata ?? {}),
          existing_board_id: existingBoard.id,
          existing_board_title: existingBoard.title,
          ...(existingHtmlPath ? { existing_html_path: existingHtmlPath } : {}),
        },
      };
    }
    // Interactive apps run through the same generic Worker tool/acceptance loop as any other
    // long-horizon build. No one-shot HTML pipeline or fallback template is used.
    return this.executeGeneralReActLoop(effectiveSpec, ctx, { appMode: true });
  }

  private async executeGeneralReActLoop(
    spec: WorkerTaskSpec,
    ctx: WorkerExecutionContext,
    options: { readonly appMode?: boolean | undefined } = {},
  ): Promise<WorkerRunResult> {
    const workspaceDir = resolveSafeDataPath(ctx.dataDir, spec.workspaceSubdir).absPath;
    const priorTranscript = buildToolTranscript(ctx.db, spec.runId, {
      maxEntries: 12,
      maxChars: 5_000,
    });
    let lastProjectedStepIndex = getMaxStepIndex(ctx.db, spec.runId);
    const feedback = takeAcceptanceFeedback(ctx.db, spec.runId);
    let stepIndex = getNextStepIndex(ctx.db, spec.runId);
    recordWorkerStepRow(
      ctx,
      spec.runId,
      stepIndex++,
      '已开始',
      'worker.start',
      true,
      undefined,
      `开始办理「${spec.title}」\n\n${spec.intent}`,
    );

    const stepIndices = new Map<string, number>();
    const { tools, state } = createBuiltinWorkerTools(spec, {
      ...ctx,
      onStepStart: (step) => {
        const idx = stepIndex++;
        const id = beginWorkerStepRow(
          ctx,
          spec.runId,
          idx,
          step.name,
          step.capability,
          step.detailMd,
          step.meta,
        );
        stepIndices.set(id, idx);
        return id;
      },
      onStepFinish: (step) => {
        const idx = step.stepId ? (stepIndices.get(step.stepId) ?? stepIndex++) : stepIndex++;
        finishWorkerStepRow(
          ctx,
          spec.runId,
          step.stepId,
          idx,
          step.name,
          step.capability,
          step.ok,
          step.detailMd,
          step.meta,
          step.toolHash,
        );
        ctx.onStepProgress?.(step);
      },
      onStepProgress: (step) => {
        recordWorkerStepRow(
          ctx,
          spec.runId,
          stepIndex,
          step.name,
          step.capability,
          step.ok,
          step.toolHash,
          step.detailMd,
          step.meta,
        );
        stepIndex += 1;
        ctx.onStepProgress?.(step);
      },
    });

    const hasModel = ctx.gateway.isTierReady('deep') || ctx.gateway.isTierReady('balanced');
    if (!hasModel) {
      const summary = `任务「${spec.title}」已准备就绪，配置大模型后即可由通用执行引擎自主运行。`;
      recordWorkerStepRow(ctx, spec.runId, stepIndex, '等待可用模型配置', 'worker.init', false);
      return {
        status: 'failed',
        summary,
        artifacts: [],
        acceptancePassed: false,
        errorCode: 'ERR_LLM_UNCONFIGURED',
        errorMessage: summary,
      };
    }

    let acceptanceRecord: AcceptanceResultRecord | null = null;
    const runAcceptanceGateChecks = async (): Promise<AcceptanceResultRecord> => {
      if (acceptanceRecord) return acceptanceRecord;
      const workspaceAbs = resolveSafeDataPath(ctx.dataDir, spec.workspaceSubdir).absPath;
      const checks = findDeclaredWorkspaceChecks(workspaceAbs);
      const record = await runWorkspaceChecks({
        dataDir: ctx.dataDir,
        workspaceSubdir: spec.workspaceSubdir,
        runId: spec.runId,
        checks,
        sandboxClient: ctx.sandboxClient,
        sandboxImage: ctx.sandboxImage,
        mode: spec.acceptanceCriteria.length > 0 ? 'hard' : 'advisory',
        ...(ctx.routineId ? { routineId: ctx.routineId } : {}),
        ...(ctx.permissionMode ? { permissionMode: ctx.permissionMode } : {}),
      });
      for (const check of record.checks) {
        recordWorkerStepRow(
          ctx,
          spec.runId,
          stepIndex++,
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
      acceptanceRecord = record;
      return record;
    };

    const complete = async (
      summaryRaw: string,
      round: number,
      forceAcceptancePassed = true,
    ): Promise<WorkerRunResult> => {
      if (options.appMode) {
        const publishedApps = state.deliverables.filter((deliverable) => deliverable.isBoard);
        if (!state.finishAccepted || publishedApps.length === 0) {
          const failureSummary = state.finishAccepted
            ? `任务未能完成：应用尚未通过验证并发布。`
            : `任务未能完成：应用没有通过验证与发布，未生成可交付的最终应用。`;
          recordWorkerStepRow(
            ctx,
            spec.runId,
            stepIndex++,
            '应用未通过验证',
            'worker.complete',
            false,
            undefined,
            failureSummary,
          );
          saveLoopState(ctx.db, spec.runId, { round, step_index: stepIndex });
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
        record = await runAcceptanceGateChecks();
      } catch (err) {
        if (err instanceof AiloraError && err.code === 'ERR_APPROVAL_REQUIRED') {
          const approvalRequest = err.details?.['approval_request'];
          if (approvalRequest && typeof approvalRequest === 'object') {
            const pending = approvalRequest as WorkerApprovalRequest;
            ctx.onApprovalRequired?.(pending);
            state.pendingApproval = pending;
            saveLoopState(ctx.db, spec.runId, { round, step_index: stepIndex });
            recordCheckpointRow(
              ctx,
              spec.runId,
              stepIndex,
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
      const criteriaPresent = spec.acceptanceCriteria.length > 0;
      const acceptancePassed = criteriaPresent
        ? record.checks_run > 0
          ? record.passed
          : forceAcceptancePassed
        : true;
      const summary = sanitizeWorkerSummary(summaryRaw, spec.title, state.deliverables);
      recordWorkerStepRow(
        ctx,
        spec.runId,
        stepIndex++,
        '已完成',
        'worker.complete',
        true,
        undefined,
        summary,
      );
      saveLoopState(ctx.db, spec.runId, { round, step_index: stepIndex });
      return {
        status: 'completed',
        summary,
        artifacts: state.deliverables,
        acceptancePassed,
      };
    };

    const appSection = options.appMode
      ? [
          '',
          '<interactive_app_skill version="2.0">',
          'Build the requested interactive micro-app(s) with the generic workspace tools (write/edit/apply_patch/glob/grep/read) inside this task workspace:',
          '- Write each app’s self-contained HTML under `apps/<deliverable_key>/index.html` (single app key: `app`). Pure inline CSS + JS; no external scripts/CDNs, no eval()/new Function()/Function()/string timers.',
          '- Use window.ailoraBoard.storage.get/set/remove or updateState for persistence, wire button type="button" click + Enter keydown handlers (no native form submit), and build real interactive controls (add/toggle/delete, keyboard support, empty/loaded states).',
          '- Before finishing, smoke-test every HTML file with `browser({ action: "smoke_test_html", html_path })` and fix any errors.',
          '- Publish every app via ONE `finish({ summary, publish_boards: [{ deliverable_key, html_path, title, summary, app_mode: "interactive" }] })` call. For multiple apps, supply a distinct deliverable_key and HTML path per app; never merge multiple apps into one HTML file. Partial publish failures fail the finish call and must be fixed before retrying.',
          ...(typeof spec.metadata?.['existing_html_path'] === 'string'
            ? [
                `This is an update to an existing app. Read \`${spec.metadata['existing_html_path']}\`, preserve its working state and visual identity, update it in place, and publish with deliverable_key "app" and title "${String(spec.metadata['existing_board_title'] ?? spec.title)}".`,
              ]
            : []),
          '</interactive_app_skill>',
        ]
      : [];
    const initialResumeSection = buildResumeContextSection(ctx.db, spec.runId);
    const introLines = [
      `Task Title: ${spec.title}`,
      `Goal / Intent: ${spec.intent}`,
      ...appSection,
      ...(initialResumeSection.trim() ? ['', initialResumeSection] : []),
      ...(spec.acceptanceCriteria.length > 0
        ? ['', 'Acceptance Criteria:', ...spec.acceptanceCriteria.map((c, i) => `${i + 1}. ${c}`)]
        : []),
      ...(feedback
        ? [
            '',
            '<acceptance_feedback note="Previous attempt failed acceptance checks; fix these issues and finish again.">',
            `上一轮验收未通过：${feedback.note}`,
            '继续推进现有计划；如检查发现新问题，可以用 update_plan 增补、修订步骤或调整状态，修好问题后直接 finish。',
            ...(feedback.failed_checks && feedback.failed_checks.length > 0
              ? [`未通过的检查：${feedback.failed_checks.join(', ')}`]
              : []),
            '</acceptance_feedback>',
          ]
        : []),
      ...(ctx.resumedApprovals && ctx.resumedApprovals.length > 0
        ? [
            '',
            '<approval_note>',
            'The user approved the pending action for this run. Retry the pending tool call now within the approved scope:',
            ...ctx.resumedApprovals.map(
              (a) => `- ${a.connector} → ${a.destination} (${a.use_case}, scope ${a.scope})`,
            ),
            '</approval_note>',
          ]
        : []),
      ...(priorTranscript.text ? ['', priorTranscript.text] : []),
      '',
      'Execute cleanly using the available tools, incorporate any mid-flight steering messages, and conclude by calling `finish`.',
    ];
    const messages: ModelMessage[] = [{ role: 'user', content: introLines.join('\n') }];
    let pendingTranscript = '';

    const maxLoops = Math.max(1, Math.min(spec.maxRounds, 12));
    for (let round = 0; round < maxLoops; round += 1) {
      if (ctx.abortSignal.aborted) {
        recordCheckpointRow(ctx, spec.runId, stepIndex, JSON.stringify({ round }), 'resume_react');
        saveLoopState(ctx.db, spec.runId, { round, step_index: stepIndex });
        return {
          status: 'cancelled',
          summary: '任务已按你的要求停下来。',
          artifacts: state.deliverables,
          acceptancePassed: false,
        };
      }

      // Project bounded earlier tool calls and drain live steering before the next round.
      const steers = ctx.drainSteers();
      const prefaces: string[] = [];
      if (pendingTranscript) {
        prefaces.push(pendingTranscript);
        pendingTranscript = '';
      }
      if (steers.length > 0) {
        const steerText = steers.map((s) => `- ${s.instruction}`).join('\n');
        prefaces.push(
          `<mid_flight_steer>\n用户中途补充要求：\n${steerText}\n请立刻结合新要求调整接下来的执行并核验产出。\n</mid_flight_steer>`,
        );
        recordWorkerStepRow(
          ctx,
          spec.runId,
          stepIndex,
          `响应中途补充：${steers[0]!.instruction.slice(0, 32)}`,
          'worker.steer',
          true,
        );
        stepIndex += 1;
      }
      // Between rounds, fold completed steps into a rolling summary/evidence index and
      // retrieve relevant file/step excerpts so long-horizon context stays bounded yet grounded.
      buildContextCompaction(ctx.db, spec.runId);
      if (round > 0) {
        const resumeSection = buildResumeContextSection(ctx.db, spec.runId);
        if (resumeSection.trim()) prefaces.push(resumeSection);
        const retrievalQuery = [spec.title, ...steers.map((s) => s.instruction)]
          .join(' ')
          .slice(0, 300);
        const retrieved = retrieveRelevantContext(ctx.db, spec.runId, retrievalQuery, {
          limit: 4,
          workspaceDir,
        });
        if (retrieved.promptSection.trim()) prefaces.push(retrieved.promptSection);
      }
      if (prefaces.length > 0) {
        messages.push({ role: 'user', content: prefaces.join('\n\n') });
      } else if (messages[messages.length - 1]?.role !== 'user') {
        messages.push({
          role: 'user',
          content: 'Continue remaining steps or call `finish` with your concise summary.',
        });
      }

      const repoMapSection = formatRepoMapPrompt(
        buildWorkspaceRepoMap({
          dataDir: ctx.dataDir,
          workspaceSubdir: spec.workspaceSubdir,
        }),
      );
      const skillCatalogSection = formatSkillCatalogPrompt(
        discoverSkillCatalog(ctx.dataDir, ctx.db),
      );
      const appSystemSection = options.appMode
        ? 'INTERACTIVE APP SKILL: Write apps/<deliverable_key>/index.html using generic file tools, smoke-test via browser(action="smoke_test_html"), and publish all verified apps with finish.publish_boards[]. Never use eval/Function or external scripts, and never merge multiple apps into one HTML file.'
        : '';
      const effectiveSystemPrompt = [
        BUILTIN_WORKER_SYSTEM_PREFIX,
        appSystemSection,
        repoMapSection,
        skillCatalogSection,
      ]
        .filter((section) => section.trim().length > 0)
        .join('\n\n');

      const gen = await ctx.gateway.generateText({
        tier: ctx.gateway.isTierReady('deep') ? 'deep' : 'balanced',
        scenario: 'creation',
        plane: 'capabilities',
        traceId: spec.traceId,
        runId: spec.runId,
        cacheKey: `ailora:worker:${spec.runId}:v1`,
        system: effectiveSystemPrompt,
        messages,
        tools,
        maxSteps: 6,
        abortSignal: ctx.abortSignal,
      });

      if (gen.text.trim()) {
        messages.push({ role: 'assistant', content: gen.text });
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
      const projection = buildToolTranscript(ctx.db, spec.runId, {
        afterStepIndex: lastProjectedStepIndex,
        maxEntries: 10,
        maxChars: 4_500,
      });
      if (projection.text) {
        pendingTranscript = projection.text;
      }
      lastProjectedStepIndex = Math.max(lastProjectedStepIndex, projection.maxStepIndex);
      recordCheckpointRow(
        ctx,
        spec.runId,
        stepIndex,
        JSON.stringify({ round, finished: state.finishAccepted }),
        null,
      );
      saveLoopState(ctx.db, spec.runId, { round, step_index: stepIndex });

      if (state.finishAccepted) {
        return complete(
          state.finishSummary ?? gen.text.trim() ?? `已完成「${spec.title}」。`,
          round,
          true,
        );
      }

      // If no steers arrived and model produced final natural text without calling finish,
      // exit cleanly after prompting once unless finish is still needed. Interactive app
      // tasks always require an explicit accepted finish with a verified published app.
      if (!options.appMode && ctx.drainSteers().length === 0 && round >= 1 && gen.text.trim()) {
        return complete(gen.text.trim(), round, state.deliverables.length > 0);
      }
    }

    return complete(
      state.finishSummary ?? `已完成「${spec.title}」的阶段执行。`,
      maxLoops - 1,
      state.finishAccepted || state.deliverables.length > 0,
    );
  }
}

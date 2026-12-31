import { randomUUID } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import type { ProgressState } from '@ailora/protocol';
import {
  appendEventLog,
  createInitialLibraryRevision,
  withImmediateTx,
  writeCurrentLibraryFileAtomic,
} from '../../db/index.js';
import { projectModelText, type ModelGateway } from '../../llm/index.js';
import type { WorkerSteerMessage } from '../../worker/index.js';
import {
  presentSopOutcome,
  retirePendingHandoffsForRun,
  type AcceptancePresentationCallback,
} from '../acceptance/index.js';
import type { RunRow, RunStore } from '../checkpointer.js';
import { getRunSpentUsd, sha256Hex } from './resume-helpers.js';

export type BuiltInSopId =
  'sop.digest.daily' | 'sop.review.weekly' | 'sop.library.triage' | 'sop.reminder.deliver';

export type BuiltInSopStepKind = 'collect' | 'synthesize' | 'publish' | 'deliver';

export interface BuiltInSopStep {
  readonly stepId: string;
  readonly name: string;
  readonly capability: string;
  readonly kind: BuiltInSopStepKind;
}

/**
 * Fixed built-in routine flows (ADR-0056): plain sequential functions with durable step
 * ledger rows. They are not a generic DAG/SOP engine; no user-defined SOP spec exists.
 */
export interface BuiltInSopCatalogItem {
  readonly id: BuiltInSopId;
  readonly titleZh: string;
  readonly titleEn: string;
  readonly description: string;
  readonly constraints: {
    readonly maxCostUsd: number;
    readonly timeoutMs: number;
  };
  readonly steps: readonly BuiltInSopStep[];
}

export const BUILT_IN_SOPS: readonly BuiltInSopCatalogItem[] = [
  {
    id: 'sop.digest.daily',
    titleZh: '每日案头晨报',
    titleEn: 'Daily Desk Digest',
    description: 'Gather recent notes and memories into a calm desk digest.',
    constraints: { maxCostUsd: 0.25, timeoutMs: 180_000 },
    steps: [
      {
        stepId: 'collect_context',
        name: '汇总近况与记忆',
        capability: 'steward.context.read',
        kind: 'collect',
      },
      {
        stepId: 'synthesize_digest',
        name: '拟写晨间摘要',
        capability: 'llm.fast_cheap.generate',
        kind: 'synthesize',
      },
      {
        stepId: 'publish_digest',
        name: '归档并递交轻声提示',
        capability: 'interaction.digest.publish',
        kind: 'publish',
      },
    ],
  },
  {
    id: 'sop.review.weekly',
    titleZh: '每周回顾手记',
    titleEn: 'Weekly Reflection Review',
    description: 'Compile weekly reflection letter grounded in stored memories and goals.',
    constraints: { maxCostUsd: 0.4, timeoutMs: 240_000 },
    steps: [
      {
        stepId: 'collect_week_context',
        name: '梳理过去七天行迹与记忆',
        capability: 'steward.context.read',
        kind: 'collect',
      },
      {
        stepId: 'compose_reflection',
        name: '整理一周复盘信笺',
        capability: 'llm.balanced.generate',
        kind: 'synthesize',
      },
      {
        stepId: 'archive_review',
        name: '放入 Ailora 的家并记入对话',
        capability: 'library.markdown.save',
        kind: 'publish',
      },
    ],
  },
  {
    id: 'sop.library.triage',
    titleZh: '整理案头纪要',
    titleEn: 'Desk Triage',
    description: 'Summarize active memories and goals into a saved desk note.',
    constraints: { maxCostUsd: 0.25, timeoutMs: 180_000 },
    steps: [
      {
        stepId: 'scan_items',
        name: '清点记忆锚点与进行中的事项',
        capability: 'steward.context.read',
        kind: 'collect',
      },
      {
        stepId: 'apply_triage',
        name: '归纳主题并生成整理纪要',
        capability: 'library.triage.apply',
        kind: 'synthesize',
      },
    ],
  },
  {
    id: 'sop.reminder.deliver',
    titleZh: '轻声提醒',
    titleEn: 'Gentle Reminder',
    description:
      'Deliver a timely, warm reminder directly in dialogue without creating extraneous files.',
    constraints: { maxCostUsd: 0.1, timeoutMs: 60_000 },
    steps: [
      {
        stepId: 'deliver_reminder',
        name: '到点递出轻声提醒',
        capability: 'interaction.reminder.deliver',
        kind: 'deliver',
      },
    ],
  },
];

export const BUILTIN_SOP_CATALOG: readonly BuiltInSopCatalogItem[] = BUILT_IN_SOPS;

const SOP_LOOKUP = new Map<string, BuiltInSopCatalogItem>(
  BUILT_IN_SOPS.map((item) => [item.id, item]),
);

export function lookupBuiltInSop(sopId: string): BuiltInSopCatalogItem | undefined {
  return SOP_LOOKUP.get(sopId);
}

export interface BuiltInSopExecutionContext {
  readonly db: DatabaseSync;
  readonly dataDir: string;
  readonly store: RunStore;
  readonly gateway: ModelGateway;
  readonly onPresentation?: AcceptancePresentationCallback | undefined;
  readonly emitRunProgress: (
    run: Pick<RunRow, 'id' | 'thread_id' | 'agent_role' | 'parent_run_id'>,
    state: ProgressState,
    reason: string,
    options?: { readonly terminal?: boolean | undefined },
  ) => void;
  readonly onEventsFlushed?: (() => void) | undefined;
  readonly postRunReplyToThread: (
    threadId: string,
    runId: string,
    text: string,
    nowIso?: string,
    options?: {
      readonly includeDeliverables?: boolean | undefined;
      readonly messageRunId?: string | null | undefined;
      readonly acceptanceStatus?: string | undefined;
    },
  ) => void;
}

function emitBuiltInFlowAborted(
  ctx: BuiltInSopExecutionContext,
  run: RunRow,
  flow: BuiltInSopCatalogItem,
): void {
  // Parity with the pre-ADR-0056 outer flow: an abort/pause settles the progress coordinator with
  // the flow's terminal idle event and flushes buffered events.
  ctx.emitRunProgress(
    run,
    'idle',
    flow.id === 'sop.reminder.deliver' ? 'reminder_complete' : 'sop_settled',
    { terminal: true },
  );
  ctx.onEventsFlushed?.();
}

export async function executeBuiltInSop(
  ctx: BuiltInSopExecutionContext,
  run: RunRow,
  flow: BuiltInSopCatalogItem,
  helpers?: {
    readonly abortSignal?: AbortSignal | undefined;
    readonly drainSteers?: (() => readonly WorkerSteerMessage[]) | undefined;
  },
): Promise<void> {
  const signal = helpers?.abortSignal;
  if (signal?.aborted) {
    emitBuiltInFlowAborted(ctx, run, flow);
    return;
  }
  let currentRun = run;
  if (
    currentRun.status === 'paused' ||
    currentRun.status === 'awaiting_user' ||
    currentRun.status === 'awaiting_approval'
  ) {
    // A paused run or human wait resumes through its explicit decision/resume path.
    // Built-in flows never create approval/human gates; historical rows stay handled by the
    // generic worker interruption path instead of being silently executed here.
    emitBuiltInFlowAborted(ctx, currentRun, flow);
    return;
  }
  if (currentRun.status === 'queued' || currentRun.status === 'failed') {
    currentRun = ctx.store.transitionRun(currentRun.id, 'running', {
      leaseOwner: 'worker-pool',
      leaseExpiresAt: new Date(Date.now() + 180_000).toISOString(),
    });
  } else if (currentRun.status === 'running') {
    withImmediateTx(ctx.db, () => {
      ctx.db
        .prepare(
          'UPDATE runs SET lease_owner = ?, lease_expires_at = ?, updated_at = ? WHERE id = ?',
        )
        .run(
          'worker-pool',
          new Date(Date.now() + 180_000).toISOString(),
          new Date().toISOString(),
          currentRun.id,
        );
    });
  } else {
    emitBuiltInFlowAborted(ctx, currentRun, flow);
    return;
  }
  if (signal?.aborted) {
    emitBuiltInFlowAborted(ctx, currentRun, flow);
    return;
  }

  const deliveryThreadId = (() => {
    const metaRow = ctx.db
      .prepare("SELECT value_json FROM run_context WHERE run_id = ? AND key = 'task_meta'")
      .get(currentRun.id) as { value_json: string } | undefined;
    if (!metaRow) return currentRun.thread_id;
    try {
      const meta = JSON.parse(metaRow.value_json) as Record<string, unknown>;
      const candidate =
        typeof meta['delivery_thread_id'] === 'string' ? meta['delivery_thread_id'] : null;
      if (!candidate) return currentRun.thread_id;
      const row = ctx.db
        .prepare("SELECT id FROM threads WHERE id = ? AND kind IN ('main','branch')")
        .get(candidate) as { id: string } | undefined;
      return row?.id ?? currentRun.thread_id;
    } catch {
      return currentRun.thread_id;
    }
  })();

  const startedMs = Date.parse(currentRun.created_at);
  const settleLimitFailure = (): boolean => {
    const failWith = (status: 'failed' | 'escalated', reason: string): void => {
      ctx.store.transitionRun(currentRun.id, status, { reason });
      ctx.emitRunProgress(
        currentRun,
        currentRun.parent_run_id ? 'idle' : 'needs_attention',
        currentRun.parent_run_id ? 'child_failed' : 'run_failed',
        { terminal: true },
      );
      ctx.onEventsFlushed?.();
    };
    if (Date.now() - startedMs > currentRun.timeout_ms) {
      failWith('failed', 'run_timeout_exceeded');
      return false;
    }
    if (getRunSpentUsd(ctx.db, currentRun.id) > currentRun.max_cost_usd) {
      failWith('escalated', 'run_cost_budget_exceeded');
      return false;
    }
    return true;
  };

  if (flow.id === 'sop.reminder.deliver') {
    const step = flow.steps[0];
    if (!step) return;
    if (!settleLimitFailure()) return;
    const idempotencyKey = `${currentRun.id}:${step.stepId}`;
    const reservation = ctx.store.reserveStep({
      runId: currentRun.id,
      stepIndex: 0,
      name: step.name,
      capability: step.capability,
      idempotencyKey,
    });
    if (!reservation.alreadySucceeded) {
      const cp = ctx.store.getLatestCheckpoint(currentRun.id);
      const rawIntent = cp?.state?.['intent'];
      const runIntent =
        typeof rawIntent === 'string' && rawIntent.trim() ? rawIntent.trim() : currentRun.title;
      const nowIso = new Date().toISOString();
      // ADR-0041 §6: reminder flow creates an internal candidate/handoff; the main
      // presentation exit is the only path that writes a user message. Explicit reminders
      // stay exempt from silence/budget gates and never trigger a verifier.
      const presented = await presentSopOutcome({
        db: ctx.db,
        dataDir: ctx.dataDir,
        run: currentRun,
        isReminder: true,
        reminderDetail: runIntent,
        isRoutine: true,
        ...(ctx.onPresentation ? { onPresentation: ctx.onPresentation } : {}),
      });
      if (signal?.aborted) {
        emitBuiltInFlowAborted(ctx, currentRun, flow);
        return;
      }
      if (presented.errorState) {
        const errorCode = presented.errorState.code;
        withImmediateTx(ctx.db, () => {
          ctx.db
            .prepare('UPDATE runs SET summary_md = ?, updated_at = ? WHERE id = ?')
            .run('', nowIso, currentRun.id);
        });
        ctx.store.completeStep(
          reservation.step.id,
          {
            step_id: step.stepId,
            attempt: 1,
            status: 'failed',
            summary: `Reminder delivery failed (${errorCode}): ${currentRun.title}`.slice(0, 500),
            outputs: {
              delivered: false,
              error_code: errorCode,
              retryable: presented.errorState.retryable,
            },
            artifacts: [],
            error: {
              code: errorCode,
              retryable: presented.errorState.retryable,
              message: `Reminder presentation failed (${errorCode})`,
            },
          },
          { nextStep: null },
        );
        ctx.store.transitionRun(currentRun.id, 'failed', {
          checkpointState: {
            completed_steps: [],
            failed_step: step.stepId,
            error_code: errorCode,
            contextByStep: {},
          },
          nextStep: null,
          reason: errorCode,
          acceptanceStatus: 'failed',
        });
        retirePendingHandoffsForRun(ctx.db, currentRun.id, nowIso, 'archive');
        ctx.emitRunProgress(currentRun, 'needs_attention', 'presentation_unavailable');
        ctx.onEventsFlushed?.();
        return;
      }
      if (presented.deliverToChat) {
        ctx.postRunReplyToThread(
          deliveryThreadId,
          currentRun.id,
          presented.presentationText,
          nowIso,
          { includeDeliverables: false },
        );
      }
      withImmediateTx(ctx.db, () => {
        ctx.db
          .prepare('UPDATE runs SET summary_md = ?, updated_at = ? WHERE id = ?')
          .run(projectModelText(presented.presentationText).slice(0, 2000), nowIso, currentRun.id);
      });
      ctx.store.completeStep(
        reservation.step.id,
        {
          step_id: step.stepId,
          attempt: 1,
          status: 'succeeded',
          summary: `Delivered reminder: ${currentRun.title}`,
          outputs: { delivered: true },
          artifacts: [],
        },
        { nextStep: null },
      );
    }
    if (signal?.aborted) {
      emitBuiltInFlowAborted(ctx, currentRun, flow);
      return;
    }
    ctx.store.transitionRun(currentRun.id, 'completed', {
      checkpointState: { completed_steps: [step.stepId], contextByStep: {} },
      nextStep: null,
      reason: 'sop_completed',
    });
    ctx.emitRunProgress(currentRun, 'idle', 'reminder_complete', { terminal: true });
    ctx.onEventsFlushed?.();
    return;
  }

  const steps = flow.steps;
  const contextByStep: Record<string, Record<string, unknown>> = {};
  const collectStep = steps.find((step) => step.kind === 'collect');
  const synthStep = steps.find((step) => step.kind === 'synthesize');

  for (let idx = 0; idx < steps.length; idx += 1) {
    const step = steps[idx];
    if (!step) continue;
    if (signal?.aborted) {
      emitBuiltInFlowAborted(ctx, currentRun, flow);
      return;
    }
    if (!settleLimitFailure()) return;
    const idempotencyKey = `${currentRun.id}:${step.stepId}`;
    const reservation = ctx.store.reserveStep({
      runId: currentRun.id,
      stepIndex: idx,
      name: step.name,
      capability: step.capability,
      idempotencyKey,
    });
    if (reservation.alreadySucceeded) {
      const savedCtx = ctx.db
        .prepare('SELECT value_json FROM run_context WHERE run_id = ? AND key = ?')
        .get(currentRun.id, `step.${step.stepId}`) as { value_json: string } | undefined;
      if (savedCtx) {
        try {
          const parsed = JSON.parse(savedCtx.value_json) as { outputs?: Record<string, unknown> };
          contextByStep[step.stepId] = parsed.outputs ?? {};
        } catch {
          // Ignore malformed historical checkpoint context; later steps fall back safely.
        }
      }
      continue;
    }

    let result: {
      readonly step_id: string;
      readonly attempt: number;
      readonly status: 'succeeded';
      readonly summary: string;
      readonly outputs: Record<string, unknown>;
      readonly artifacts: [];
    };

    if (step.kind === 'collect') {
      const claims = ctx.db
        .prepare(
          "SELECT topic, text FROM claims WHERE status = 'active' ORDER BY salience DESC LIMIT 12",
        )
        .all() as Array<{ topic: string; text: string }>;
      const goals = ctx.db
        .prepare(
          "SELECT title, status FROM goals WHERE status = 'active' ORDER BY updated_at DESC LIMIT 10",
        )
        .all() as Array<{ title: string; status: string }>;
      result = {
        step_id: step.stepId,
        attempt: 1,
        status: 'succeeded',
        summary: `Collected ${claims.length} claims, ${goals.length} goals`,
        outputs: { claims, goals },
        artifacts: [],
      };
    } else if (step.kind === 'synthesize') {
      const collected = (collectStep ? contextByStep[collectStep.stepId] : {}) as {
        claims?: Array<{ topic: string; text: string }>;
        goals?: Array<{ title: string }>;
      };
      const claimLines = (collected.claims ?? []).map((c) => `- [${c.topic}] ${c.text}`).join('\n');
      const goalLines = (collected.goals ?? []).map((g) => `- ${g.title}`).join('\n');

      let bodyMd = '';
      if (ctx.gateway.isTierReady('fast_cheap')) {
        const gen = await ctx.gateway.generateText({
          tier: flow.id === 'sop.review.weekly' ? 'balanced' : 'fast_cheap',
          scenario: 'watch',
          plane: 'orchestrator',
          layer: 'worker',
          traceId: currentRun.trace_id,
          runId: currentRun.id,
          system:
            'You are Ailora compiling a calm, concise personal desk note in warm prose Markdown. Stick strictly to the supplied data.',
          prompt: `Task: ${flow.titleZh}\nGoals:\n${goalLines || '(none)'}\nMemories:\n${claimLines || '(none)'}`,
          ...(signal ? { abortSignal: signal } : {}),
        });
        if (signal?.aborted) {
          emitBuiltInFlowAborted(ctx, currentRun, flow);
          return;
        }
        bodyMd = gen.text;
      } else {
        bodyMd = [
          `# ${flow.titleZh}`,
          '',
          `### 进行中的「关注」(${(collected.goals ?? []).length} 项)`,
          goalLines || '- 案头暂未挂起固定事项。',
          '',
          `### 重点记忆锚点 (${(collected.claims ?? []).length} 条)`,
          claimLines || '- 记忆库仍很轻盈。',
        ].join('\n');
      }
      if (signal?.aborted) {
        emitBuiltInFlowAborted(ctx, currentRun, flow);
        return;
      }
      result = {
        step_id: step.stepId,
        attempt: 1,
        status: 'succeeded',
        summary: `Composed ${flow.titleZh}`,
        outputs: { markdown: bodyMd },
        artifacts: [],
      };
    } else {
      const synth = (synthStep ? contextByStep[synthStep.stepId] : undefined) as
        { markdown?: string } | undefined;
      const md = synth?.markdown ?? `${flow.titleZh} 已完成。`;
      const nowIso = new Date().toISOString();
      const libId = `lib_${randomUUID()}`;
      const storagePath = `library/${libId}.md`;
      const mdBytes = Buffer.from(md, 'utf8');

      withImmediateTx(ctx.db, () => {
        ctx.db
          .prepare(
            `INSERT INTO library_items (
               id, source_run_id, title, artifact_kind, mime_type, content_hash, storage_path, bytes, tags_json, created_at
             ) VALUES (?, ?, ?, 'markdown', 'text/markdown', ?, ?, ?, '["sop"]', ?)`,
          )
          .run(
            libId,
            currentRun.id,
            flow.titleZh,
            sha256Hex(md),
            storagePath,
            mdBytes.byteLength,
            nowIso,
          );
        writeCurrentLibraryFileAtomic({
          db: ctx.db,
          dataDir: ctx.dataDir,
          storagePath,
          bytes: mdBytes,
          previousBytes: null,
        });
        createInitialLibraryRevision({
          db: ctx.db,
          dataDir: ctx.dataDir,
          itemId: libId,
          title: flow.titleZh,
          bytes: mdBytes,
          createdAt: nowIso,
        });
        appendEventLog(ctx.db, {
          eventType: 'library.updated',
          entityType: 'library_item',
          entityId: libId,
          payload: { title: flow.titleZh, run_id: currentRun.id },
          createdAt: nowIso,
        });
      });

      result = {
        step_id: step.stepId,
        attempt: 1,
        status: 'succeeded',
        summary: `Published ${flow.titleZh} to library`,
        outputs: { library_item_id: libId },
        artifacts: [],
      };
    }

    if (signal?.aborted) {
      emitBuiltInFlowAborted(ctx, currentRun, flow);
      return;
    }
    ctx.store.completeStep(reservation.step.id, result, {
      nextStep: steps[idx + 1]?.stepId ?? null,
    });
    contextByStep[step.stepId] = result.outputs;
  }

  if (signal?.aborted) {
    emitBuiltInFlowAborted(ctx, currentRun, flow);
    return;
  }
  ctx.store.transitionRun(currentRun.id, 'completed', {
    checkpointState: { completed_steps: steps.map((step) => step.stepId), contextByStep },
    nextStep: null,
    reason: 'sop_completed',
  });

  const presented = await presentSopOutcome({
    db: ctx.db,
    dataDir: ctx.dataDir,
    run: currentRun,
    isReminder: false,
    isRoutine: Boolean(currentRun.idempotency_key?.startsWith('routine:')),
    ...(ctx.onPresentation ? { onPresentation: ctx.onPresentation } : {}),
  });
  const nowIso = new Date().toISOString();
  if (presented.errorState) {
    ctx.emitRunProgress(currentRun, 'needs_attention', 'presentation_unavailable');
  }
  if (presented.deliverToChat) {
    ctx.postRunReplyToThread(deliveryThreadId, currentRun.id, presented.presentationText, nowIso, {
      includeDeliverables: presented.includeDeliverables,
    });
  }
  withImmediateTx(ctx.db, () => {
    ctx.db
      .prepare('UPDATE runs SET summary_md = ?, updated_at = ? WHERE id = ?')
      .run(projectModelText(presented.presentationText).slice(0, 2000), nowIso, currentRun.id);
  });
  if (!presented.errorState) {
    ctx.emitRunProgress(currentRun, 'idle', 'delivery_complete', { terminal: true });
  }
  ctx.onEventsFlushed?.();
}

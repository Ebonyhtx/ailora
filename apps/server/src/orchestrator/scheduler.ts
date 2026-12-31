import { randomUUID } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import {
  AiloraError,
  WORKER_ADAPTER_LABELS,
  safeJsonParse,
  type ThreadInboxItem,
} from '@ailora/protocol';
import {
  appendAuditLog,
  appendEventLog,
  ensureWorkspaceThread,
  withImmediateTx,
  withImmediateTxIfNeeded,
} from '../db/index.js';
import type { RunRow, RunStore } from './checkpointer.js';
import {
  RoutineInboxEmitter,
  type RoutineAttentionGatePort,
  type RoutineWebPushPayload,
} from './routine-inbox-emitter.js';
import {
  RoutineConfigSchema,
  computeNextCronTimestamp,
  getOwnedGoal,
  insertRoutineRecord,
  parseRoutineConfig,
  type RegisterRoutineInput,
  type RoutineConfig,
  type RoutineRow,
} from './routine-service.js';

export {
  RoutineConfigSchema,
  computeNextCronTimestamp,
  parseRoutineConfig,
  type RoutineConfig,
  type RoutineRow,
};
export type { RegisterRoutineInput };

export interface RoutineTickOutcome {
  readonly routineId: string;
  readonly spawnedRun: RunRow | null;
  readonly inboxItem?: ThreadInboxItem | null | undefined;
  readonly skippedMisfire: boolean;
  readonly nextRunAt: string;
  readonly errorCode?: string | undefined;
  readonly errorMessage?: string | undefined;
}

export interface RoutineSchedulerLogger {
  warn(fields: Record<string, unknown>, message: string): void;
  error?(fields: Record<string, unknown>, message: string): void;
}

export type RoutineSchedulerAttentionGate = RoutineAttentionGatePort;

export interface RoutineSchedulerOptions {
  readonly logger?: RoutineSchedulerLogger | undefined;
  readonly attentionGate?: RoutineSchedulerAttentionGate | undefined;
  /** Optional shared Lane 3 `RoutineInboxEmitter`; created automatically when omitted. */
  readonly routineInboxEmitter?: RoutineInboxEmitter | undefined;
  /** Immediate Lane 1 wakeup callback when a zero-deferral reminder enqueues into `thread_inbox`. */
  readonly onInboxEnqueued?:
    | ((threadId: string, item: ThreadInboxItem) => void | Promise<void>)
    | undefined;
  /** Optional Web Push notification hook for reminders and scheduled routine completions. */
  readonly onWebPush?: ((payload: RoutineWebPushPayload) => void | Promise<void>) | undefined;
}

/**
 * Persistent SQLite lease-safe scheduler evaluating due `routines` and enforcing misfire policy.
 * Under ADR-0123 Lane 3:
 * - Explicit reminders (`kind === 'reminder'` / `sop.reminder.deliver`) enqueue directly into
 *   `thread_inbox` with `priority = REMINDER_INBOX_PRIORITY` (`100`) and ZERO deferral.
 * - Scheduled Cron routines & App Scheduled Actions dispatch directly into `lane: 'cron'`.
 */
export class RoutineScheduler {
  private readonly routineInboxEmitter: RoutineInboxEmitter;

  constructor(
    private readonly db: DatabaseSync,
    private readonly store: RunStore,
    private readonly options?: RoutineSchedulerOptions | undefined,
  ) {
    this.routineInboxEmitter =
      options?.routineInboxEmitter ??
      new RoutineInboxEmitter(db, {
        ...(options?.attentionGate ? { attentionGate: options.attentionGate } : {}),
        ...(options?.onInboxEnqueued ? { onInboxEnqueued: options.onInboxEnqueued } : {}),
        ...(options?.onWebPush ? { onWebPush: options.onWebPush } : {}),
      });
  }

  registerRoutine(input: RegisterRoutineInput): RoutineRow {
    return withImmediateTxIfNeeded(this.db, () => {
      const threadId = input.threadId ?? input.config?.target_thread_id ?? 'thread_main';
      const resolvedGoalId = input.goalId ?? null;
      if (resolvedGoalId) {
        const goal = getOwnedGoal(this.db, resolvedGoalId, threadId);
        if (!goal) {
          throw new AiloraError(
            'ERR_VALIDATION',
            'Linked Watch item was not found in this conversation.',
          );
        }
      }
      return insertRoutineRecord(this.db, input);
    });
  }

  tickDueRoutines(options: {
    readonly threadId: string;
    readonly nowMs?: number | undefined;
  }): readonly RoutineTickOutcome[] {
    const nowMs = options.nowMs ?? Date.now();
    const nowIso = new Date(nowMs).toISOString();

    const due = this.db
      .prepare(
        'SELECT * FROM routines WHERE enabled = 1 AND next_run_at <= ? ORDER BY next_run_at ASC',
      )
      .all(nowIso) as unknown as RoutineRow[];

    const outcomes: RoutineTickOutcome[] = [];

    for (const routine of due) {
      let cfg: RoutineConfig | null = null;
      try {
        const rawCfg = safeJsonParse<unknown>(routine.config_json);
        const parsedCfg = RoutineConfigSchema.safeParse(rawCfg);
        if (parsedCfg.success) cfg = parsedCfg.data;
      } catch {
        cfg = null;
      }
      if (!cfg) {
        this.disableInvalidRoutine(routine.id, routine.next_run_at, 'invalid_config', nowIso);
        outcomes.push({
          routineId: routine.id,
          spawnedRun: null,
          skippedMisfire: false,
          nextRunAt: routine.next_run_at,
          errorCode: 'invalid_config',
        });
        continue;
      }
      const isOneShot = cfg.one_shot || routine.cron_expr.trim() === '@once';
      let nextRunAt: string;
      try {
        nextRunAt = isOneShot
          ? nowIso
          : computeNextCronTimestamp(routine.cron_expr, nowMs, cfg.time_zone ?? 'UTC');
      } catch {
        this.disableInvalidRoutine(routine.id, routine.next_run_at, 'invalid_schedule', nowIso);
        outcomes.push({
          routineId: routine.id,
          spawnedRun: null,
          skippedMisfire: false,
          nextRunAt: routine.next_run_at,
          errorCode: 'invalid_schedule',
        });
        continue;
      }
      const dueMs = Date.parse(routine.next_run_at);
      // Treat >15 minutes behind schedule as misfire subject to misfire_policy.
      const isMisfire = Number.isFinite(dueMs) && nowMs - dueMs > 15 * 60_000;

      if (isMisfire && routine.misfire_policy === 'skip') {
        withImmediateTx(this.db, () => {
          this.db
            .prepare(
              `UPDATE routines
               SET enabled = ?, next_run_at = ?, last_run_at = ?, last_status = 'skipped_misfire'
               WHERE id = ? AND next_run_at = ?`,
            )
            .run(isOneShot ? 0 : 1, nextRunAt, nowIso, routine.id, routine.next_run_at);
          appendEventLog(this.db, {
            eventType: 'routine.updated',
            entityType: 'routine',
            entityId: routine.id,
            payload: { routine_id: routine.id, status: 'skipped_misfire' },
            createdAt: nowIso,
          });
        });
        outcomes.push({
          routineId: routine.id,
          spawnedRun: null,
          skippedMisfire: true,
          nextRunAt,
        });
        continue;
      }

      const claimChanged = withImmediateTx(this.db, () => {
        const res = this.db
          .prepare(
            `UPDATE routines
             SET enabled = ?, next_run_at = ?, last_run_at = ?, last_status = ?
             WHERE id = ? AND next_run_at = ?`,
          )
          .run(isOneShot ? 0 : 1, nextRunAt, nowIso, 'dispatched', routine.id, routine.next_run_at);
        if (res.changes === 1 && !isOneShot) {
          appendEventLog(this.db, {
            eventType: 'routine.updated',
            entityType: 'routine',
            entityId: routine.id,
            payload: {
              routine_id: routine.id,
              status: 'dispatched',
            },
            createdAt: nowIso,
          });
        }
        return res.changes === 1;
      });

      if (!claimChanged) {
        continue;
      }

      try {
        const isReminder = cfg.kind === 'reminder' || routine.sop_id === 'sop.reminder.deliver';
        let spawned: RunRow | null = null;
        let inboxItem: ThreadInboxItem | null = null;

        if (isReminder) {
          const deliveryThreadId = cfg.target_thread_id ?? routine.thread_id ?? options.threadId;
          const sourceText =
            typeof routine.source_text === 'string' && routine.source_text.trim().length > 0
              ? routine.source_text
              : null;
          const reminderDetail = sourceText ?? cfg.intent ?? routine.title;
          const emitted = this.routineInboxEmitter.emitReminderToInbox({
            threadId: deliveryThreadId,
            routineId: routine.id,
            title: routine.title,
            detail: reminderDetail,
            scheduledAt: routine.next_run_at,
            dedupeKey: `reminder:${routine.id}:${routine.next_run_at}`,
            nowIso,
          });
          inboxItem = emitted.item;
        } else {
          spawned = this.spawnRunForRoutine(
            routine,
            cfg,
            routine.next_run_at,
            nowIso,
            options.threadId,
          );
        }

        if (isOneShot) {
          withImmediateTx(this.db, () => {
            this.db
              .prepare("UPDATE routines SET last_status = 'completed' WHERE id = ?")
              .run(routine.id);
            appendEventLog(this.db, {
              eventType: 'routine.updated',
              entityType: 'routine',
              entityId: routine.id,
              payload: {
                routine_id: routine.id,
                status: 'completed',
              },
              createdAt: nowIso,
            });
          });
        }

        outcomes.push({
          routineId: routine.id,
          spawnedRun: spawned,
          ...(inboxItem ? { inboxItem } : {}),
          skippedMisfire: false,
          nextRunAt,
        });
      } catch (err) {
        const errorCode = err instanceof AiloraError ? err.code : 'ERR_ROUTINE_DISPATCH_FAILED';
        const errorMessage =
          err instanceof Error ? err.message.slice(0, 300) : String(err).slice(0, 300);
        const logFields: Record<string, unknown> = {
          event: 'scheduler.routine_dispatch_failed',
          routine_id: routine.id,
          thread_id: routine.thread_id,
          is_one_shot: isOneShot,
          next_run_at: routine.next_run_at,
          error_code: errorCode,
          err_message: errorMessage,
        };
        if (this.options?.logger) {
          const logFn = this.options.logger.error ?? this.options.logger.warn;
          logFn.call(
            this.options.logger,
            { ...logFields, err },
            'scheduler.routine_dispatch_failed',
          );
        } else {
          try {
            process.stderr.write(
              `${JSON.stringify({ level: 'error', time: nowIso, ...logFields })}\n`,
            );
          } catch {
            // Never let stderr write errors mask durable failure recording.
          }
        }
        const safeTitle = routine.title.trim().slice(0, 72) || '定时事项';
        const alertTitle =
          cfg.kind === 'reminder'
            ? `提醒未能按时发出：${safeTitle}`
            : `约定未能按时启动：${safeTitle}`;
        const dedupeKey = `routine_dispatch_failed:${routine.id}:${routine.next_run_at}`;
        withImmediateTx(this.db, () => {
          this.db
            .prepare('UPDATE routines SET last_status = ? WHERE id = ?')
            .run('dispatch_failed', routine.id);
          appendEventLog(this.db, {
            eventType: 'routine.updated',
            entityType: 'routine',
            entityId: routine.id,
            payload: {
              routine_id: routine.id,
              status: 'dispatch_failed',
              is_one_shot: isOneShot,
              error_code: errorCode,
              error_message: errorMessage,
            },
            createdAt: nowIso,
          });
          appendAuditLog(this.db, {
            actor: 'system:scheduler',
            plane: 'orchestrator',
            action: 'routine.dispatch_failed',
            targetRef: routine.id,
            metadata: {
              routine_id: routine.id,
              thread_id: routine.thread_id,
              is_one_shot: isOneShot,
              next_run_at: routine.next_run_at,
              error_code: errorCode,
              error_message: errorMessage,
            },
            timestamp: nowIso,
          });
          if (this.options?.attentionGate) {
            try {
              this.options.attentionGate.evaluateAndEnqueue({
                kind: 'run_alert',
                refId: routine.id,
                title: alertTitle,
                urgency: 0.75,
                actionability: 0.75,
                requiresExplicitApproval: true,
                userRequested: isOneShot,
                dedupeKey,
                nowIso,
              });
            } catch {
              // Best-effort attention enqueue; routine status/event/audit remain persisted.
            }
          } else {
            const existingAlert = this.db
              .prepare(
                'SELECT id FROM attention_queue WHERE dedupe_key = ? AND resolved_at IS NULL LIMIT 1',
              )
              .get(dedupeKey) as { id: string } | undefined;
            if (!existingAlert) {
              const attentionId = `att_${randomUUID()}`;
              this.db
                .prepare(
                  `INSERT INTO attention_queue (
                     id, kind, ref_id, title, urgency, actionability,
                     surface_target, expires_at, created_at, dedupe_key, suppressed_reason, resolved_at
                   ) VALUES (?, 'run_alert', ?, ?, 0.75, 0.75, 'capsule', NULL, ?, ?, NULL, NULL)`,
                )
                .run(attentionId, routine.id, alertTitle, nowIso, dedupeKey);
              appendEventLog(this.db, {
                eventType: 'capsule.updated',
                entityType: 'attention',
                entityId: attentionId,
                payload: {
                  attention_id: attentionId,
                  kind: 'run_alert',
                  surface_target: 'capsule',
                  suppressed_reason: null,
                  title: alertTitle,
                },
                createdAt: nowIso,
              });
            }
          }
        });
        outcomes.push({
          routineId: routine.id,
          spawnedRun: null,
          skippedMisfire: false,
          nextRunAt,
          errorCode: 'dispatch_failed',
          errorMessage,
        });
      }
    }

    return outcomes;
  }

  /**
   * One malformed routine row must never poison the whole scheduler tick. Disable it with an
   * audited status so later due routines still run and the user can delete/repair it.
   */
  private disableInvalidRoutine(
    routineId: string,
    nextRunAt: string,
    status: 'invalid_config' | 'invalid_schedule',
    nowIso: string,
  ): void {
    withImmediateTx(this.db, () => {
      this.db
        .prepare('UPDATE routines SET enabled = 0, last_status = ? WHERE id = ?')
        .run(status, routineId);
      appendEventLog(this.db, {
        eventType: 'routine.updated',
        entityType: 'routine',
        entityId: routineId,
        payload: { routine_id: routineId, status, next_run_at: nextRunAt },
        createdAt: nowIso,
      });
    });
  }

  /**
   * Manually triggers any configured routine immediately without altering its cron next_run_at.
   */
  triggerRoutineNow(
    routineId: string,
    options: {
      readonly threadId?: string | undefined;
      readonly nowMs?: number | undefined;
    } = {},
  ): RunRow {
    const routine = this.db.prepare('SELECT * FROM routines WHERE id = ?').get(routineId) as
      RoutineRow | undefined;
    if (!routine) {
      throw new AiloraError('ERR_NOT_FOUND', `Routine "${routineId}" not found`);
    }
    if (routine.paused_by === 'goal_lifecycle') {
      throw new AiloraError(
        'ERR_CONFLICT',
        'This commitment is closed with its Watch item; reopen the Watch item before triggering it.',
      );
    }
    const cfg = parseRoutineConfig(routine.config_json);
    const nowMs = options.nowMs ?? Date.now();
    const nowIso = new Date(nowMs).toISOString();
    const preserveFinishedOneShot =
      routine.cron_expr.trim() === '@once' &&
      routine.enabled === 0 &&
      (routine.last_status === 'completed' || routine.last_status === 'skipped_misfire');
    const nextStatus = preserveFinishedOneShot ? routine.last_status : 'manual';
    withImmediateTx(this.db, () => {
      if (preserveFinishedOneShot) {
        this.db.prepare('UPDATE routines SET last_run_at = ? WHERE id = ?').run(nowIso, routine.id);
      } else {
        this.db
          .prepare("UPDATE routines SET last_run_at = ?, last_status = 'manual' WHERE id = ?")
          .run(nowIso, routine.id);
      }
      appendEventLog(this.db, {
        eventType: 'routine.updated',
        entityType: 'routine',
        entityId: routine.id,
        payload: { routine_id: routine.id, status: nextStatus },
        createdAt: nowIso,
      });
    });
    const isReminder = cfg.kind === 'reminder' || routine.sop_id === 'sop.reminder.deliver';
    if (isReminder) {
      const deliveryThreadId =
        cfg.target_thread_id ?? routine.thread_id ?? options.threadId ?? 'thread_main';
      const sourceText =
        typeof routine.source_text === 'string' && routine.source_text.trim().length > 0
          ? routine.source_text
          : null;
      const reminderDetail = sourceText ?? cfg.intent ?? routine.title;
      const manualSuffix = `manual:${randomUUID()}`;
      this.routineInboxEmitter.emitReminderToInbox({
        threadId: deliveryThreadId,
        routineId: routine.id,
        title: routine.title,
        detail: reminderDetail,
        scheduledAt: nowIso,
        dedupeKey: `reminder:${routine.id}:${manualSuffix}`,
        nowIso,
      });
      const spawned = this.spawnRunForRoutine(
        routine,
        cfg,
        manualSuffix,
        nowIso,
        deliveryThreadId,
      );
      this.store.transitionRun(spawned.id, 'running', { nowIso });
      return this.store.transitionRun(spawned.id, 'completed', {
        reason: 'reminder_enqueued_to_inbox',
        acceptanceStatus: 'passed',
        nowIso,
      });
    }
    return this.spawnRunForRoutine(
      routine,
      cfg,
      `manual:${randomUUID()}`,
      nowIso,
      options.threadId ?? routine.thread_id ?? 'thread_main',
    );
  }

  private spawnRunForRoutine(
    routine: RoutineRow,
    cfg: RoutineConfig,
    idempotencySuffix: string,
    nowIso: string,
    defaultThreadId: string,
  ): RunRow {
    const isAgentTask = cfg.kind === 'agent';
    // Agent routines no longer carry a pseudo SOP id; fixed reminder/content routines keep one.
    const flowId = isAgentTask ? null : routine.sop_id;
    const deliveryThreadId = cfg.target_thread_id ?? routine.thread_id ?? defaultThreadId;
    const resolvedGoalId = routine.goal_id;
    const existingGoal = resolvedGoalId
      ? getOwnedGoal(this.db, resolvedGoalId, deliveryThreadId)
      : undefined;
    const goalId = existingGoal?.id ?? null;
    // Linked Goal/App routines execute background process work inside the owner's hidden
    // workspace thread while deterministic delivery stays on routines.thread_id. Zero-scatter
    // routines (no Goal/board) remain on their original thread with zero behavior change.
    let workspaceThreadId: string | null = null;
    if (goalId) {
      workspaceThreadId = ensureWorkspaceThread(this.db, {
        ownerKind: 'goal',
        ownerId: goalId,
        nowIso,
      }).threadId;
    } else if (cfg.board_id) {
      const board = this.db
        .prepare('SELECT id FROM boards WHERE id = ? AND deleted_at IS NULL')
        .get(cfg.board_id) as { id: string } | undefined;
      if (board) {
        workspaceThreadId = ensureWorkspaceThread(this.db, {
          ownerKind: 'board',
          ownerId: board.id,
          nowIso,
        }).threadId;
      }
    }
    const runThreadId = workspaceThreadId ?? deliveryThreadId;
    const sourceText =
      typeof routine.source_text === 'string' && routine.source_text.trim().length > 0
        ? routine.source_text
        : null;
    const modelNotes = cfg.intent ?? 'Scheduled routine execution';
    const runIntent = sourceText ?? modelNotes ?? routine.title;
    const spawned = this.store.spawnRun(
      {
        schema_version: '1.0',
        idempotency_key: `routine:${routine.id}:${idempotencySuffix}`,
        trace_id: `tr_rtn_${randomUUID()}`,
        thread_id: runThreadId,
        session_key: `ailora:scheduler:${routine.id}`,
        title: routine.title,
        intent: runIntent,
        acceptance_criteria: [],
        mode: flowId ? 'sop' : 'react',
        ...(flowId ? { sop_id: flowId } : {}),
        lane: 'cron',
        credential_scope: cfg.credential_scope ?? [],
        constraints: {
          max_rounds: cfg.max_rounds ?? 8,
          max_cost_usd: cfg.max_cost_usd ?? 0.5,
          timeout_ms: cfg.timeout_ms ?? 300_000,
          durability: 'async',
        },
        input_refs: [],
        worker_label: isAgentTask
          ? ((cfg.worker_adapter !== 'builtin' ? cfg.target_agent : undefined) ??
            WORKER_ADAPTER_LABELS[
              (cfg.worker_adapter as keyof typeof WORKER_ADAPTER_LABELS) ?? 'builtin'
            ] ??
            'Ailora')
          : flowId
            ? '例行整理'
            : 'Ailora',
        worker_role: isAgentTask ? 'scheduled' : flowId ? 'sop' : 'scheduled',
      },
      nowIso,
    );

    withImmediateTxIfNeeded(this.db, () => {
      // Every scheduled routine run enters Lane 3 (`lane = 'cron'`) and keeps durable lineage.
      this.db
        .prepare(
          `UPDATE runs
           SET lane = 'cron',
               routine_id = COALESCE(routine_id, ?),
               goal_id = COALESCE(goal_id, ?)
           WHERE id = ?`,
        )
        .run(routine.id, goalId, spawned.run.id);
      if (spawned.created) {
        if (isAgentTask) {
          this.db
            .prepare('UPDATE runs SET worker_adapter = ? WHERE id = ?')
            .run(cfg.worker_adapter ?? 'builtin', spawned.run.id);
        }
        // Built-in SOP flows also need deterministic delivery targeting so Goal/App-linked
        // reminders publish on routines.thread_id while executing in the hidden workspace.
        const taskMeta = {
          intent: runIntent,
          source_text: sourceText ?? modelNotes,
          model_notes: modelNotes,
          ...(routine.source_message_id ? { source_message_id: routine.source_message_id } : {}),
          routine_id: routine.id,
          ...(isAgentTask
            ? {
                permission_mode: cfg.permission_mode ?? 'auto',
                worker_adapter: cfg.worker_adapter ?? 'builtin',
                ...(cfg.worker_adapter === 'acp' || cfg.worker_adapter === 'a2a'
                  ? { runtime_backend: cfg.worker_adapter }
                  : {}),
                ...(cfg.worker_adapter !== 'builtin' && cfg.target_agent
                  ? { target_agent: cfg.target_agent }
                  : {}),
                ...(cfg.worker_adapter === 'acp' && cfg.runner_device_id
                  ? { runner_device_id: cfg.runner_device_id }
                  : {}),
                ...(cfg.worker_adapter === 'acp' && cfg.target_agent
                  ? { runner_profile_id: cfg.target_agent }
                  : {}),
              }
            : {}),
          ...(goalId ? { goal_id: goalId } : {}),
          ...(cfg.board_id ? { board_id: cfg.board_id } : {}),
          ...(cfg.app_action_id ? { app_action_id: cfg.app_action_id } : {}),
          ...(cfg.origin_channel ? { origin_channel: cfg.origin_channel } : {}),
          ...(cfg.origin_channel !== 'inbound_email' &&
          cfg.expected_recipients &&
          cfg.expected_recipients.length > 0
            ? { expected_recipients: cfg.expected_recipients }
            : {}),
          ...(cfg.origin_channel !== 'inbound_email' &&
          cfg.expected_sites &&
          cfg.expected_sites.length > 0
            ? { expected_sites: cfg.expected_sites }
            : {}),
          delivery_thread_id: deliveryThreadId,
          ...(workspaceThreadId ? { workspace_thread_id: workspaceThreadId } : {}),
        };
        this.db
          .prepare(
            `INSERT OR REPLACE INTO run_context (run_id, key, value_json, updated_at)
             VALUES (?, 'task_meta', ?, ?)`,
          )
          .run(spawned.run.id, JSON.stringify(taskMeta), nowIso);
        if (goalId) {
          const updatedGoal = this.db
            .prepare('UPDATE goals SET updated_at = ? WHERE id = ?')
            .run(nowIso, goalId);
          if (updatedGoal.changes > 0) {
            appendEventLog(this.db, {
              eventType: 'goal.updated',
              entityType: 'goal',
              entityId: goalId,
              payload: { goal_id: goalId, routine_id: routine.id, run_id: spawned.run.id },
              createdAt: nowIso,
            });
          }
        }
      }
    });

    return this.store.requireRun(spawned.run.id);
  }
}

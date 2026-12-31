import { randomUUID } from 'node:crypto';
import { tool, type ToolSet } from 'ai';
import type { AgentProfileCard } from '@ailora/protocol';
import {
  ManageGoalsInputSchema,
  ManageSchedulesInputSchema,
  RECALL_EPISODES_DEFAULT_LIMIT,
  RECALL_EPISODES_MAX_LIMIT,
  RECALL_EPISODES_MAX_OUTPUT_BYTES,
  RECALL_MAX_OUTPUT_BYTES,
  RECALL_RUN_LOGS_MAX_OUTPUT_BYTES,
  RecallInputSchema,
  TOOL_REGISTRY,
  clipUntrustedText,
  normalizeEmailRecipientList,
  normalizeOrigin,
  safeJsonParse,
  wrapUntrustedToolResult,
} from '@ailora/protocol';
import { buildRoutineSetupAutonomyOffers } from '../../approval/index.js';
import { appendEventLog, refreshGoalWorkspaceReadme, withImmediateTx } from '../../db/index.js';
import {
  createRoutineWithWatchGoal,
  describeCronScheduleZh,
  linkRoutineToGoal,
  setGoalLifecycleStatus,
} from '../../orchestrator/index.js';
import {
  queryThreadEpisodes,
  type EpisodeEntitiesJson,
  type ThreadEpisodeRow,
} from '../../steward/index.js';
import { cleanModelText, latestUserMessageText } from '../tool-helpers.js';
import { MAX_RECALL_MESSAGE_CHARS, recallMessages } from '../message-recall.js';
import { recallRunLogs, redactRunLogText, type RecalledRunLog } from '../run-log-recall.js';
import { resolveDelegateRuntimeSelection } from './delegate-runtime.js';
import { resolveUserTimezone, type InteractionToolsContext, type TurnCardState } from './shared.js';

const MAX_RECALL_EPISODE_SUMMARY_CHARS = 2_000;
const MAX_RECALL_EPISODE_ENTITIES = 24;
const MAX_RECALL_EPISODE_ENTITY_CHARS = 80;

interface RecalledEpisodeEntry {
  readonly id: string;
  readonly thread_id: string;
  readonly seq: number;
  readonly source: ThreadEpisodeRow['source'];
  readonly source_uri: string;
  readonly from_message_id: string | null;
  readonly to_message_id: string;
  readonly created_at: string;
  readonly summary: string;
  readonly entities: string | null;
  readonly truncated: boolean;
  readonly original_chars: number;
}

function buildRecalledEpisodeEntry(ep: ThreadEpisodeRow): RecalledEpisodeEntry {
  const sourceUri = `ailora://threads/${encodeURIComponent(ep.thread_id)}/episodes/${ep.seq}`;
  const redactedSummary = redactRunLogText(ep.summary_md);
  const clippedSummary = clipUntrustedText(redactedSummary, MAX_RECALL_EPISODE_SUMMARY_CHARS);
  const summaryTruncated = redactedSummary.length > clippedSummary.length;

  let wrappedEntities: string | null = null;
  let entitiesTruncated = false;
  const parsedEntities = safeJsonParse<Partial<EpisodeEntitiesJson>>(ep.entities_json);
  if (parsedEntities && Array.isArray(parsedEntities.entities)) {
    const rawEntities = parsedEntities.entities.filter(
      (item): item is string => typeof item === 'string' && item.trim().length > 0,
    );
    if (rawEntities.length > MAX_RECALL_EPISODE_ENTITIES) entitiesTruncated = true;
    const sanitized = rawEntities.slice(0, MAX_RECALL_EPISODE_ENTITIES).map((item) => {
      const redacted = redactRunLogText(item.trim());
      if (redacted.length > MAX_RECALL_EPISODE_ENTITY_CHARS) {
        entitiesTruncated = true;
        return clipUntrustedText(redacted, MAX_RECALL_EPISODE_ENTITY_CHARS);
      }
      return redacted;
    });
    if (sanitized.length > 0) {
      wrappedEntities = wrapUntrustedToolResult(`${sourceUri}#entities`, sanitized);
    }
  }

  return {
    id: ep.id,
    thread_id: ep.thread_id,
    seq: ep.seq,
    source: ep.source,
    source_uri: sourceUri,
    from_message_id: ep.from_message_id,
    to_message_id: ep.to_message_id,
    created_at: ep.created_at,
    summary: wrapUntrustedToolResult(sourceUri, clippedSummary),
    entities: wrappedEntities,
    truncated: summaryTruncated || entitiesTruncated,
    original_chars: redactedSummary.length,
  };
}

export function createMemoryGoalTools(
  ctx: InteractionToolsContext,
  turnCardState: TurnCardState,
): {
  readonly recall: ToolSet[string];
  readonly manage_goals?: ToolSet[string];
  readonly manage_schedules: ToolSet[string];
} {
  const manageGoals =
    ctx.originChannel === 'inbound_email'
      ? undefined
      : tool({
          description: TOOL_REGISTRY['manage_goals']!.description,
          inputSchema: ManageGoalsInputSchema,
          execute: async ({ action, kind, goal_id, parent_id, routine_id, title, subtitle }) => {
            if (ctx.originChannel === 'inbound_email') {
              return {
                ok: false,
                error_code: 'ERR_POLICY_DENIED',
                error: 'Inbound email turns cannot create or modify Watch items.',
              };
            }
            const nowIso = new Date().toISOString();
            const cleanedTitle = cleanModelText(title);
            const cleanedSubtitle = cleanModelText(subtitle);
            if (routine_id) {
              const ownedRoutine = ctx.db
                .prepare('SELECT id FROM routines WHERE id = ? AND thread_id = ?')
                .get(routine_id, ctx.threadId);
              if (!ownedRoutine) {
                return {
                  ok: false,
                  error: 'Target commitment was not found in this conversation.',
                };
              }
            }
            const attachRoutine = (goalId: string): void => {
              if (!routine_id) return;
              const linked = linkRoutineToGoal(ctx.db, {
                routineId: routine_id,
                goalId,
                threadId: ctx.threadId,
                nowIso,
              });
              if (!linked.ok) throw new Error(linked.error);
            };

            if (action === 'create' || action === 'add_subgoal') {
              const cleanTitle = cleanedTitle;
              if (!cleanTitle) {
                return { ok: false, error: 'title is required to create a Watch item.' };
              }
              const resolvedParent =
                action === 'add_subgoal' ? (parent_id ?? goal_id ?? null) : null;
              // A pending routine_setup slip with track_in_watch=true already owns the goal that
              // will be created atomically on confirmation. Refuse a parallel manage_watch create
              // so the pending-confirmation invariant holds even if the model tries both tools.
              if (!resolvedParent) {
                const pendingSetups = ctx.db
                  .prepare(
                    `SELECT questions_json FROM interaction_cards
                 WHERE thread_id = ? AND card_kind = 'routine_setup' AND status = 'pending'
                   AND (expires_at IS NULL OR expires_at > ?)
                 ORDER BY created_at DESC LIMIT 5`,
                  )
                  .all(ctx.threadId, nowIso) as Array<{ questions_json?: string | null }>;
                const pendingTracked = pendingSetups.some((row) => {
                  try {
                    const parsed = JSON.parse(String(row.questions_json ?? '{}')) as Record<
                      string,
                      unknown
                    >;
                    return parsed['track_in_watch'] === true && !parsed['goal_id'];
                  } catch {
                    return false;
                  }
                });
                if (pendingTracked) {
                  return {
                    ok: false,
                    error:
                      'A pending routine confirmation already includes this Watch goal; wait for the confirmation slip instead of creating the goal separately.',
                  };
                }
              }
              if (resolvedParent) {
                const parentRow = ctx.db
                  .prepare('SELECT id, thread_id, parent_id FROM goals WHERE id = ?')
                  .get(resolvedParent) as
                  { id: string; thread_id: string; parent_id: string | null } | undefined;
                if (!parentRow || parentRow.thread_id !== ctx.threadId) {
                  return {
                    ok: false,
                    error: 'Target parent Watch item was not found in this conversation.',
                  };
                }
                if (parentRow.parent_id) {
                  return {
                    ok: false,
                    error:
                      'Sub-goals support one level only; add this item under the top-level goal instead.',
                  };
                }
              }
              if (!resolvedParent) {
                const existing = ctx.db
                  .prepare(
                    "SELECT id, title, subtitle, status FROM goals WHERE status = 'active' AND parent_id IS NULL AND title = ? AND thread_id = ?",
                  )
                  .get(cleanTitle, ctx.threadId) as
                  | { id: string; title: string; subtitle: string | null; status: string }
                  | undefined;
                if (existing) {
                  if (subtitle !== undefined || routine_id) {
                    withImmediateTx(ctx.db, () => {
                      if (subtitle !== undefined) {
                        ctx.db
                          .prepare('UPDATE goals SET subtitle = ?, updated_at = ? WHERE id = ?')
                          .run(cleanedSubtitle || null, nowIso, existing.id);
                        refreshGoalWorkspaceReadme(ctx.db, existing.id, nowIso);
                      }
                      attachRoutine(existing.id);
                      appendEventLog(ctx.db, {
                        eventType: 'goal.updated',
                        entityType: 'goal',
                        entityId: existing.id,
                        payload: {
                          goal_id: existing.id,
                          title: cleanTitle,
                          ...(routine_id ? { routine_id } : {}),
                        },
                        createdAt: nowIso,
                      });
                    });
                    ctx.onDeskStateChanged?.();
                    ctx.flushEvents();
                  }
                  return {
                    ok: true,
                    goal_id: existing.id,
                    title: cleanTitle,
                    updated_existing: true,
                    ...(routine_id ? { routine_id } : {}),
                  };
                }
              }

              const newId = `gol_${randomUUID()}`;
              withImmediateTx(ctx.db, () => {
                ctx.db
                  .prepare(
                    `INSERT INTO goals (id, kind, parent_id, title, subtitle, status, thread_id, created_at, updated_at)
                 VALUES (?, ?, ?, ?, ?, 'active', ?, ?, ?)`,
                  )
                  .run(
                    newId,
                    kind ?? 'goal',
                    resolvedParent,
                    cleanTitle,
                    cleanedSubtitle || null,
                    ctx.threadId,
                    nowIso,
                    nowIso,
                  );
                refreshGoalWorkspaceReadme(ctx.db, newId, nowIso);
                attachRoutine(newId);
                appendEventLog(ctx.db, {
                  eventType: 'goal.updated',
                  entityType: 'goal',
                  entityId: newId,
                  payload: {
                    goal_id: newId,
                    title: cleanTitle,
                    parent_id: resolvedParent,
                    ...(routine_id ? { routine_id } : {}),
                  },
                  createdAt: nowIso,
                });
              });
              ctx.onToolExecuted?.({
                name: 'manage_goals',
                summary: `${resolvedParent ? '添入子关注' : '收入关注'}：${cleanTitle}`,
                ok: true,
              });
              ctx.onDeskStateChanged?.();
              ctx.flushEvents();
              return {
                ok: true,
                goal_id: newId,
                title: cleanTitle,
                status: 'active',
                ...(routine_id ? { routine_id } : {}),
              };
            }

            const target = goal_id
              ? (ctx.db
                  .prepare('SELECT id, title, status FROM goals WHERE id = ? AND thread_id = ?')
                  .get(goal_id, ctx.threadId) as
                  { id: string; title: string; status: string } | undefined)
              : cleanedTitle
                ? (ctx.db
                    .prepare(
                      'SELECT id, title, status FROM goals WHERE title = ? AND thread_id = ? ORDER BY updated_at DESC LIMIT 1',
                    )
                    .get(cleanedTitle, ctx.threadId) as
                    { id: string; title: string; status: string } | undefined)
                : undefined;
            if (!target) {
              return {
                ok: false,
                error: 'Target Watch item was not found in this conversation.',
              };
            }

            const nextStatus =
              action === 'complete' ? 'done' : action === 'reopen' ? 'active' : undefined;
            if (routine_id && nextStatus === 'done') {
              return {
                ok: false,
                error: 'Cannot attach a commitment to a Watch item that is being completed.',
              };
            }
            if (routine_id && action !== 'reopen' && target.status !== 'active') {
              return {
                ok: false,
                error: 'Target Watch item is closed; reopen it before attaching a commitment.',
              };
            }
            let closedRoutineIds: string[] = [];
            let reopenedRoutineIds: string[] = [];
            withImmediateTx(ctx.db, () => {
              if (cleanedTitle && action === 'update') {
                ctx.db
                  .prepare('UPDATE goals SET title = ?, updated_at = ? WHERE id = ?')
                  .run(cleanedTitle, nowIso, target.id);
              }
              if (subtitle !== undefined) {
                ctx.db
                  .prepare('UPDATE goals SET subtitle = ?, updated_at = ? WHERE id = ?')
                  .run(cleanedSubtitle || null, nowIso, target.id);
              }
              if (kind && action === 'update') {
                ctx.db
                  .prepare('UPDATE goals SET kind = ?, updated_at = ? WHERE id = ?')
                  .run(kind, nowIso, target.id);
              }
              if (nextStatus) {
                const transition = setGoalLifecycleStatus(ctx.db, {
                  goalId: target.id,
                  status: nextStatus,
                  nowIso,
                });
                closedRoutineIds = transition.closedRoutineIds;
                reopenedRoutineIds = transition.reopenedRoutineIds;
              }
              if (nextStatus !== 'done') attachRoutine(target.id);
              if ((cleanedTitle && action === 'update') || subtitle !== undefined) {
                refreshGoalWorkspaceReadme(ctx.db, target.id, nowIso);
              }
              if (!nextStatus) {
                // setGoalLifecycleStatus emits its own goal.updated event.
                appendEventLog(ctx.db, {
                  eventType: 'goal.updated',
                  entityType: 'goal',
                  entityId: target.id,
                  payload: {
                    goal_id: target.id,
                    status: nextStatus,
                    ...(routine_id ? { routine_id } : {}),
                  },
                  createdAt: nowIso,
                });
              }
            });
            ctx.onToolExecuted?.({
              name: 'manage_goals',
              summary: `${action === 'complete' ? '完成关注' : '更新关注'}：${cleanedTitle || target.title}`,
              ok: true,
            });
            ctx.onDeskStateChanged?.();
            ctx.flushEvents();
            return {
              ok: true,
              goal_id: target.id,
              status: nextStatus ?? 'active',
              ...(routine_id ? { routine_id } : {}),
              closed_routine_ids: closedRoutineIds,
              reopened_routine_ids: reopenedRoutineIds,
            };
          },
        });

  return {
    recall: tool({
      description: TOOL_REGISTRY['recall']!.description,
      inputSchema: RecallInputSchema,
      execute: async (rawInput) => {
        const parsed = RecallInputSchema.safeParse(rawInput);
        if (!parsed.success) {
          return {
            ok: false,
            error_code: 'ERR_VALIDATION',
            error: parsed.error.issues[0]?.message ?? 'Invalid recall parameters',
            retryable: false,
          };
        }
        const {
          scope,
          query,
          message_id,
          run_id,
          status,
          after,
          before,
          before_seq,
          limit,
          thread_scope,
        } = parsed.data;
        if (scope === 'episodes' && thread_scope === 'all' && before_seq !== undefined) {
          return {
            ok: false,
            error_code: 'ERR_VALIDATION',
            error: 'before_seq is only supported with thread_scope="thread"',
            retryable: false,
          };
        }

        const timeZone = resolveUserTimezone(ctx.db);
        const includeMessages = scope === 'messages' || scope === 'all';
        const includeEpisodes = scope === 'episodes' || scope === 'all';
        const includeRuns = scope === 'runs' || scope === 'all';

        const messages = includeMessages
          ? [
              ...recallMessages({
                db: ctx.db,
                threadId: ctx.threadId,
                timeZone,
                ...(query ? { query } : {}),
                ...(message_id ? { messageId: message_id } : {}),
                ...(after ? { after } : {}),
                ...(before ? { before } : {}),
                limit,
                scope: thread_scope,
                ...(message_id ? { maxTextChars: MAX_RECALL_MESSAGE_CHARS } : {}),
              }),
            ]
          : [];

        const rawLimitProvided =
          rawInput &&
          typeof rawInput === 'object' &&
          'limit' in (rawInput as Record<string, unknown>) &&
          (rawInput as Record<string, unknown>)['limit'] !== undefined;
        const episodesLimit =
          scope === 'episodes' && !rawLimitProvided
            ? RECALL_EPISODES_DEFAULT_LIMIT
            : Math.min(limit, RECALL_EPISODES_MAX_LIMIT);
        const episodes: RecalledEpisodeEntry[] = [];
        let episodesHasMore = false;
        if (includeEpisodes) {
          try {
            const epResult = queryThreadEpisodes({
              db: ctx.db,
              threadId: ctx.threadId,
              ...(query ? { query } : {}),
              ...(thread_scope === 'thread' && before_seq !== undefined
                ? { beforeSeq: before_seq }
                : {}),
              limit: episodesLimit,
              scope: thread_scope,
            });
            episodesHasMore = epResult.hasMore;
            for (const ep of epResult.episodes) {
              episodes.push(buildRecalledEpisodeEntry(ep));
            }
          } catch {
            if (scope === 'episodes') {
              return {
                ok: false,
                error_code: 'ERR_RECALL_EPISODES',
                error: 'Episode recall unavailable',
                retryable: true,
              };
            }
          }
        }

        let logs: RecalledRunLog[] = [];
        let runsHasMore = false;
        let runsOutputTruncated = false;
        if (includeRuns) {
          try {
            const runResult = recallRunLogs({
              db: ctx.db,
              threadId: ctx.threadId,
              ...(run_id ? { runId: run_id } : {}),
              ...(query ? { query } : {}),
              ...(status ? { status } : {}),
              ...(after ? { after } : {}),
              ...(before ? { before } : {}),
              limit: Math.min(limit, 8),
              scope: thread_scope,
            });
            runsHasMore = runResult.has_more;
            runsOutputTruncated = runResult.output_truncated;
            logs = [...runResult.logs];
            // Preserve hidden `workspace` thread isolation when scanning across all threads.
            if (thread_scope === 'all' && logs.length > 0) {
              const workspaceRunIds = new Set<string>();
              try {
                const wsRows = ctx.db
                  .prepare(
                    `SELECT r.id FROM runs r
                     JOIN threads t ON t.id = r.thread_id
                     WHERE t.kind = 'workspace'`,
                  )
                  .all() as Array<{ id: string }>;
                for (const r of wsRows) workspaceRunIds.add(r.id);
              } catch {
                // ignore
              }
              if (workspaceRunIds.size > 0) {
                logs = logs.filter((entry) => !workspaceRunIds.has(entry.run_id));
              }
            }
          } catch {
            if (scope === 'runs') {
              return {
                ok: false,
                error_code: 'ERR_RECALL_RUN_LOGS',
                error: 'Run log recall unavailable',
                retryable: true,
              };
            }
          }
        }

        let outputTruncated = runsOutputTruncated;
        let hasMore = episodesHasMore || runsHasMore;
        const computeNextBeforeSeq = (): number | null => {
          if (!includeEpisodes || thread_scope !== 'thread' || !episodesHasMore) return null;
          const last = episodes[episodes.length - 1];
          return last && last.seq > 0 ? last.seq : null;
        };
        const makeResult = () => ({
          ok: true as const,
          scope,
          thread_scope,
          time_zone: timeZone,
          count:
            (includeMessages ? messages.length : 0) +
            (includeEpisodes ? episodes.length : 0) +
            (includeRuns ? logs.length : 0),
          has_more: hasMore,
          output_truncated: outputTruncated,
          ...(includeMessages ? { messages: [...messages] } : {}),
          ...(includeEpisodes
            ? { episodes: [...episodes], next_before_seq: computeNextBeforeSeq() }
            : {}),
          ...(includeRuns ? { logs: [...logs] } : {}),
        });

        const maxOutputBytes =
          scope === 'episodes'
            ? RECALL_EPISODES_MAX_OUTPUT_BYTES
            : scope === 'runs'
              ? RECALL_RUN_LOGS_MAX_OUTPUT_BYTES
              : RECALL_MAX_OUTPUT_BYTES;
        while (Buffer.byteLength(JSON.stringify(makeResult()), 'utf8') > maxOutputBytes) {
          const candidates: Array<{ key: 'logs' | 'episodes' | 'messages'; size: number }> = [];
          if (logs.length > 0) {
            candidates.push({
              key: 'logs',
              size: Buffer.byteLength(JSON.stringify(logs[logs.length - 1]), 'utf8'),
            });
          }
          if (episodes.length > 0) {
            candidates.push({
              key: 'episodes',
              size: Buffer.byteLength(JSON.stringify(episodes[episodes.length - 1]), 'utf8'),
            });
          }
          if (messages.length > 0) {
            candidates.push({
              key: 'messages',
              size: Buffer.byteLength(JSON.stringify(messages[messages.length - 1]), 'utf8'),
            });
          }
          if (candidates.length === 0) break;
          candidates.sort((a, b) => b.size - a.size);
          const drop = candidates[0]!.key;
          if (drop === 'logs') {
            logs.pop();
            runsHasMore = true;
          } else if (drop === 'episodes') {
            episodes.pop();
            episodesHasMore = true;
          } else {
            messages.pop();
          }
          hasMore = true;
          outputTruncated = true;
        }

        return makeResult();
      },
    }),

    ...(manageGoals ? { manage_goals: manageGoals } : {}),

    manage_schedules: tool({
      description: TOOL_REGISTRY['manage_schedules']!.description,
      inputSchema: ManageSchedulesInputSchema,
      execute: async ({
        action = 'create_once',
        kind = 'reminder',
        permission_mode = 'auto',
        runtime_backend,
        target_agent,
        title,
        reminder_text,
        delay_minutes,
        run_at_iso,
        cron_expr,
        goal_id,
        routine_id,
        track_in_watch,
        goal_title,
        goal_subtitle,
        expected_recipients,
        expected_sites,
      }) => {
        const nowMs = Date.now();
        const nowIso = new Date(nowMs).toISOString();
        const tz = resolveUserTimezone(ctx.db);
        const isInboundEmail = ctx.originChannel === 'inbound_email';
        const normalizedExpectedRecipients = isInboundEmail
          ? []
          : normalizeEmailRecipientList([expected_recipients]);
        const normalizedExpectedSites: string[] = [];
        if (!isInboundEmail) {
          for (const rawSite of expected_sites ?? []) {
            const origin = normalizeOrigin(rawSite, { assumeHttps: true });
            if (origin && !normalizedExpectedSites.includes(origin)) {
              normalizedExpectedSites.push(origin);
            }
          }
        }

        if (action === 'pause' || action === 'resume') {
          if (isInboundEmail) {
            return {
              ok: false,
              error_code: 'ERR_POLICY_DENIED',
              error: 'Inbound email turns cannot pause or resume existing commitments.',
            };
          }
          if (!routine_id) return { ok: false, error: 'routine_id is required to pause/resume.' };
          const ownedRoutine = ctx.db
            .prepare(
              'SELECT id, thread_id, goal_id, paused_by, resume_enabled FROM routines WHERE id = ?',
            )
            .get(routine_id) as
            | {
                id: string;
                thread_id: string;
                goal_id: string | null;
                paused_by: string | null;
                resume_enabled: number | null;
              }
            | undefined;
          if (!ownedRoutine || ownedRoutine.thread_id !== ctx.threadId) {
            return {
              ok: false,
              error: 'Target commitment was not found in this conversation.',
            };
          }
          if (action === 'resume') {
            if (ownedRoutine.paused_by === 'goal_lifecycle') {
              return {
                ok: false,
                error:
                  'This commitment is closed with its Watch item; reopen the Watch item to restore it.',
              };
            }
            const linkedGoalId = ownedRoutine.goal_id;
            if (linkedGoalId) {
              const linkedGoal = ctx.db
                .prepare('SELECT status FROM goals WHERE id = ?')
                .get(linkedGoalId) as { status: string } | undefined;
              if (linkedGoal && linkedGoal.status !== 'active') {
                return {
                  ok: false,
                  error:
                    'Linked Watch item is closed; reopen it or detach the commitment before enabling.',
                };
              }
            }
          }
          const enabled = action === 'resume' ? 1 : 0;
          const nextResumeEnabled =
            action === 'pause' && ownedRoutine.paused_by === 'goal_lifecycle'
              ? 0
              : ownedRoutine.resume_enabled;
          withImmediateTx(ctx.db, () => {
            ctx.db
              .prepare(
                'UPDATE routines SET enabled = ?, thread_id = ?, resume_enabled = ? WHERE id = ?',
              )
              .run(enabled, ctx.threadId, nextResumeEnabled, routine_id);
            appendEventLog(ctx.db, {
              eventType: 'routine.updated',
              entityType: 'routine',
              entityId: routine_id,
              payload: { routine_id, enabled: enabled === 1 },
              createdAt: nowIso,
            });
          });
          ctx.onDeskStateChanged?.();
          ctx.flushEvents();
          return { ok: true, routine_id, enabled: enabled === 1 };
        }

        const cleanTitle =
          cleanModelText(title) || cleanModelText(reminder_text).slice(0, 48) || '轻声提醒';
        const intentText = cleanModelText(reminder_text) || cleanTitle;
        // Never persist raw unwrapped inbound email text as trusted routine provenance.
        const sourceText = isInboundEmail
          ? null
          : (ctx.sourceText ?? '').trim() ||
            latestUserMessageText(ctx.db, ctx.threadId).trim() ||
            intentText;
        const sourceMessageId = ctx.sourceMessageId ?? null;
        const resolvedKind = kind === 'agent' ? 'agent' : 'reminder';
        if (isInboundEmail && resolvedKind === 'reminder') {
          return {
            ok: false,
            error_code: 'ERR_POLICY_DENIED',
            error:
              'Inbound email turns cannot create reminders without in-app confirmation; ask the user or propose a scheduled agent commitment card instead.',
          };
        }
        const resolvedSopId = resolvedKind === 'agent' ? null : 'sop.reminder.deliver';
        const requestedBackend = runtime_backend;
        const requestedTarget = target_agent?.trim() || undefined;
        let routineWorkerAdapter: 'builtin' | 'acp' | 'a2a' = 'builtin';
        let routineTargetAgent: string | undefined;
        let routineRunnerDeviceId: string | undefined;
        let routineTargetOffline = false;
        if (requestedBackend === 'builtin' && requestedTarget) {
          return {
            ok: false,
            error_code: 'ERR_VALIDATION',
            error: 'target_agent cannot be set when runtime_backend is "builtin".',
          };
        }
        if ((requestedBackend && requestedBackend !== 'builtin') || requestedTarget) {
          if (resolvedKind !== 'agent') {
            return {
              ok: false,
              error_code: 'ERR_VALIDATION',
              error:
                'External execution backends (acp/a2a) can only be bound to scheduled agent tasks (`kind="agent"`), not plain reminders.',
            };
          }
          const onlineSelection = await resolveDelegateRuntimeSelection(ctx, {
            worker_profile: requestedBackend ?? 'builtin',
            ...(requestedBackend ? { runtime_backend: requestedBackend } : {}),
            ...(requestedTarget ? { target_agent: requestedTarget } : {}),
          });
          if (onlineSelection.ok) {
            routineWorkerAdapter = onlineSelection.selection.backend;
            routineTargetAgent =
              routineWorkerAdapter !== 'builtin'
                ? (onlineSelection.selection.target_agent ?? undefined)
                : undefined;
            routineRunnerDeviceId =
              routineWorkerAdapter === 'acp'
                ? (onlineSelection.selection.runner_device_id ?? undefined)
                : undefined;
          } else {
            // For scheduled commitments, also allow binding to a currently offline paired ACP
            // profile when it matches unambiguously, while failing closed on unknown/ambiguous targets.
            let allProfiles: readonly AgentProfileCard[] = [];
            try {
              allProfiles = ctx.runtimeProfiles ? await ctx.runtimeProfiles() : [];
            } catch {
              allProfiles = [];
            }
            const candidates = allProfiles.filter((profile) => {
              if (profile.runtime_kind === 'builtin') return false;
              if (requestedBackend && profile.runtime_kind !== requestedBackend) return false;
              if (!requestedTarget) return true;
              const lowered = requestedTarget.toLowerCase();
              return (
                profile.id === requestedTarget ||
                profile.id.toLowerCase() === lowered ||
                profile.display_name.toLowerCase() === lowered
              );
            });
            const distinctTargets = new Set(
              candidates.map((p) => `${p.runtime_kind}:${p.runner_device_id ?? ''}:${p.id}`),
            );
            if (candidates.length === 0) {
              return {
                ok: false,
                error_code: onlineSelection.error_code,
                error: onlineSelection.error,
              };
            }
            if (distinctTargets.size > 1) {
              return {
                ok: false,
                error_code: 'ERR_AGENT_NOT_FOUND',
                error: requestedTarget
                  ? `Agent "${requestedTarget}" matches multiple external profiles across devices or backends; specify a unique agent first.`
                  : 'Multiple offline external agent profiles exist; name the specific target_agent to bind to this commitment.',
              };
            }
            const chosen = candidates[0]!;
            routineWorkerAdapter = chosen.runtime_kind === 'a2a' ? 'a2a' : 'acp';
            routineTargetAgent = chosen.id;
            routineRunnerDeviceId =
              routineWorkerAdapter === 'acp' ? (chosen.runner_device_id ?? undefined) : undefined;
            routineTargetOffline = !chosen.online;
          }
        }
        if (isInboundEmail && routineWorkerAdapter !== 'builtin') {
          return {
            ok: false,
            error_code: 'ERR_POLICY_DENIED',
            error:
              'Inbound email turns cannot bind scheduled commitments to external ACP or A2A runtimes.',
          };
        }
        if (goal_id) {
          const ownedGoal = ctx.db
            .prepare('SELECT id, thread_id, status FROM goals WHERE id = ?')
            .get(goal_id) as { id: string; thread_id: string; status: string } | undefined;
          if (!ownedGoal || ownedGoal.thread_id !== ctx.threadId) {
            return { ok: false, error: 'Linked Watch item was not found in this conversation.' };
          }
          if (ownedGoal.status !== 'active') {
            return {
              ok: false,
              error: 'Target Watch item is closed; reopen it before attaching a commitment.',
            };
          }
        }
        const resolvedGoalTitle = cleanModelText(goal_title) || cleanTitle;
        const trimmedReminder = cleanModelText(reminder_text);
        const resolvedGoalSubtitle =
          goal_subtitle !== undefined
            ? cleanModelText(goal_subtitle) || null
            : trimmedReminder && trimmedReminder !== cleanTitle
              ? trimmedReminder.slice(0, 300)
              : null;
        // Plain reminders and one-shot commitments never auto-create a goal.
        // ADR-0067 C3: recurring agent commitments only link/create a Watch goal when
        // the user explicitly asked for tracking (`track_in_watch: true`).
        const autoTrackGoal =
          resolvedKind === 'agent' && action === 'create_recurring' && track_in_watch === true;
        const willCreatePendingGoal = Boolean(autoTrackGoal && !goal_id);

        const emitRoutineSetupCard = (input: {
          readonly mode: 'once' | 'recurring';
          readonly cron_expr: string;
          readonly next_run_at?: string | undefined;
          readonly one_shot: boolean;
          readonly remind_at?: string | undefined;
        }): Record<string, unknown> => {
          if (turnCardState.emittedQuestionCardInTurn) {
            return {
              ok: false,
              deduplicated: true,
              note:
                turnCardState.lastQuestionKind === 'question'
                  ? `A structured card ("${turnCardState.lastQuestionTitle}") is already shown in chat this turn and is visible to the user now. Do not create a second slip for the same decision; let the user answer the existing card or proceed in prose. Never tell the user a card failed or did not load.`
                  : `A confirmation card ("${turnCardState.lastQuestionTitle}") is already shown in chat this turn and is visible to the user now. Do not create a duplicate slip; let the user decide the existing card first and create any other commitment in a later turn. Never tell the user the card failed or did not load.`,
            };
          }
          const msgId = `msg_${randomUUID()}`;
          const cardId = `crd_${randomUUID().slice(0, 12)}`;
          const expiresAt = new Date(Date.now() + 24 * 60 * 60 * 1000).toISOString();
          const executorLabel =
            routineWorkerAdapter !== 'builtin'
              ? `外部代理「${routineTargetAgent ?? routineWorkerAdapter.toUpperCase()}」`
              : 'Ailora';
          const promptText =
            input.mode === 'once'
              ? `到点后由 ${executorLabel} 自动办理「${cleanTitle}」吗？`
              : `按「${describeCronScheduleZh(input.cron_expr)}」由 ${executorLabel} 自动办理「${cleanTitle}」吗？`;
          let pendingGoalId: string | null = null;
          let offerGoalTitle: string | null = null;
          let offerGoalId: string | null = null;
          if (goal_id) {
            const goalRow = ctx.db
              .prepare('SELECT id, title FROM goals WHERE id = ? AND thread_id = ?')
              .get(goal_id, ctx.threadId) as { id: string; title: string } | undefined;
            if (goalRow) {
              offerGoalId = goalRow.id;
              offerGoalTitle = goalRow.title;
            }
          } else if (willCreatePendingGoal) {
            const existingGoal = ctx.db
              .prepare(
                `SELECT id, title FROM goals
                 WHERE thread_id = ? AND status = 'active' AND parent_id IS NULL AND title = ?
                 ORDER BY updated_at DESC, created_at DESC LIMIT 1`,
              )
              .get(ctx.threadId, resolvedGoalTitle) as { id: string; title: string } | undefined;
            pendingGoalId = existingGoal?.id ?? `gol_${randomUUID()}`;
            offerGoalId = pendingGoalId;
            offerGoalTitle = existingGoal?.title ?? resolvedGoalTitle;
          }
          const autonomyOffers = isInboundEmail
            ? []
            : buildRoutineSetupAutonomyOffers(ctx.db, {
                ...(offerGoalId ? { goalId: offerGoalId } : {}),
                ...(offerGoalTitle ? { goalTitle: offerGoalTitle } : {}),
                ...(normalizedExpectedRecipients.length > 0
                  ? { expectedRecipients: normalizedExpectedRecipients }
                  : {}),
                ...(normalizedExpectedSites.length > 0
                  ? { expectedSites: normalizedExpectedSites }
                  : {}),
              });
          const contentPayload = {
            id: msgId,
            card_id: cardId,
            kind: 'routine_setup',
            card_kind: 'routine_setup',
            title: cleanTitle,
            prompt: promptText,
            status: 'pending',
            expires_at: expiresAt,
            routine_kind: resolvedKind,
            cron_expr: input.cron_expr,
            ...(routineWorkerAdapter !== 'builtin'
              ? {
                  worker_adapter: routineWorkerAdapter,
                  ...(routineTargetAgent ? { target_agent: routineTargetAgent } : {}),
                }
              : {}),
            ...(autonomyOffers.length > 0 ? { autonomy_offers: autonomyOffers } : {}),
          };
          const setupParams = {
            title: cleanTitle,
            cron_expr: input.cron_expr,
            sop_id: resolvedSopId,
            intent: intentText,
            source_text: sourceText,
            source_message_id: sourceMessageId,
            ...(isInboundEmail ? { origin_channel: 'inbound_email' as const } : {}),
            goal_id: goal_id ?? null,
            time_zone: tz,
            one_shot: input.one_shot,
            track_in_watch: autoTrackGoal,
            goal_title: willCreatePendingGoal ? resolvedGoalTitle : null,
            goal_subtitle: willCreatePendingGoal ? resolvedGoalSubtitle : null,
            pending_goal_id: pendingGoalId,
            autonomy_offers: autonomyOffers,
            ...(normalizedExpectedRecipients.length > 0
              ? { expected_recipients: normalizedExpectedRecipients }
              : {}),
            ...(normalizedExpectedSites.length > 0
              ? { expected_sites: normalizedExpectedSites }
              : {}),
            ...(routineWorkerAdapter !== 'builtin'
              ? {
                  worker_adapter: routineWorkerAdapter,
                  ...(routineTargetAgent ? { target_agent: routineTargetAgent } : {}),
                  ...(routineRunnerDeviceId ? { runner_device_id: routineRunnerDeviceId } : {}),
                }
              : {}),
            ...(input.next_run_at ? { next_run_at: input.next_run_at } : {}),
            ...(input.remind_at ? { remind_at: input.remind_at } : {}),
          };
          withImmediateTx(ctx.db, () => {
            ctx.db
              .prepare(
                `INSERT INTO interaction_cards (
                   id, thread_id, message_id, run_id, approval_id, card_kind, title,
                   questions_json, status, blocks_presence, expires_at, created_at, updated_at
                 ) VALUES (?, ?, ?, NULL, NULL, 'routine_setup', ?, ?, 'pending', 0, ?, ?, ?)`,
              )
              .run(
                cardId,
                ctx.threadId,
                msgId,
                cleanTitle,
                JSON.stringify(setupParams),
                expiresAt,
                nowIso,
                nowIso,
              );
            ctx.db
              .prepare(
                `INSERT INTO messages (
                   id, thread_id, role, content_json, client_mutation_id, run_id, unread, created_at
                 ) VALUES (?, ?, 'card', ?, NULL, NULL, 1, ?)`,
              )
              .run(msgId, ctx.threadId, JSON.stringify(contentPayload), nowIso);
            appendEventLog(ctx.db, {
              eventType: 'card.updated',
              entityType: 'card',
              entityId: cardId,
              payload: {
                card_id: cardId,
                message_id: msgId,
                thread_id: ctx.threadId,
                status: 'pending',
              },
              createdAt: nowIso,
            });
            appendEventLog(ctx.db, {
              eventType: 'message.created',
              entityType: 'message',
              entityId: msgId,
              payload: {
                message_id: msgId,
                thread_id: ctx.threadId,
                role: 'card',
                content: contentPayload,
              },
              createdAt: nowIso,
            });
          });
          ctx.onToolExecuted?.({
            name: 'manage_schedules',
            summary: `待确认约定：${cleanTitle}`,
            ok: true,
            meta: {
              one_shot: input.one_shot,
              pending_authorization: true,
              will_create_goal: willCreatePendingGoal,
            },
          });
          ctx.flushEvents();
          turnCardState.emittedQuestionCardInTurn = true;
          turnCardState.lastQuestionKind = 'routine_setup';
          turnCardState.lastQuestionTitle = cleanTitle;
          return {
            ok: true,
            pending_authorization: true,
            card_id: cardId,
            message_id: msgId,
            title: cleanTitle,
            kind: resolvedKind,
            cron_expr: input.cron_expr,
            worker_adapter: routineWorkerAdapter,
            ...(routineTargetAgent ? { target_agent: routineTargetAgent } : {}),
            ...(routineTargetOffline ? { target_agent_currently_offline: true } : {}),
            goal_id: goal_id ?? null,
            will_create_goal: willCreatePendingGoal,
            pending_goal: willCreatePendingGoal
              ? { title: resolvedGoalTitle, subtitle: resolvedGoalSubtitle }
              : null,
            note: 'A confirmation card is already shown in chat and visible to the user, waiting for them to allow automatic runs or ask first before the schedule and its Watch goal are created. Do not call present for this same decision; reply briefly that the card is in chat and wait for the user to choose on it. Never claim the card failed or did not load.',
          };
        };

        if (action === 'create_once') {
          const targetIso =
            run_at_iso ?? new Date(nowMs + Math.round((delay_minutes ?? 5) * 60_000)).toISOString();
          if (resolvedKind === 'agent' && (permission_mode === 'auto' || isInboundEmail)) {
            return emitRoutineSetupCard({
              mode: 'once',
              cron_expr: '@once',
              next_run_at: targetIso,
              remind_at: targetIso,
              one_shot: true,
            });
          }
          const createdResult = createRoutineWithWatchGoal(ctx.db, {
            threadId: ctx.threadId,
            title: cleanTitle,
            cronExpr: '@once',
            sopId: resolvedSopId,
            misfirePolicy: 'run_once',
            nextRunAtIso: targetIso,
            nowMs,
            goalId: goal_id ?? null,
            trackInWatch: false,
            sourceText,
            sourceMessageId,
            config: {
              kind: resolvedKind,
              permission_mode,
              ...(isInboundEmail ? { origin_channel: 'inbound_email' as const } : {}),
              worker_adapter: routineWorkerAdapter,
              ...(routineTargetAgent ? { target_agent: routineTargetAgent } : {}),
              ...(routineRunnerDeviceId ? { runner_device_id: routineRunnerDeviceId } : {}),
              one_shot: true,
              intent: intentText,
              target_thread_id: ctx.threadId,
              remind_at: targetIso,
              time_zone: tz,
              ...(normalizedExpectedRecipients.length > 0
                ? { expected_recipients: normalizedExpectedRecipients }
                : {}),
              ...(normalizedExpectedSites.length > 0
                ? { expected_sites: normalizedExpectedSites }
                : {}),
            },
          });
          if (!createdResult.ok) return { ok: false, error: createdResult.error };
          const created = createdResult.routine;

          ctx.onToolExecuted?.({
            name: 'manage_schedules',
            summary: `立下定时约定：${cleanTitle}`,
            ok: true,
            meta: { one_shot: true, goal_id: createdResult.goalId },
          });
          ctx.onDeskStateChanged?.();
          ctx.flushEvents();
          return {
            ok: true,
            routine_id: created.id,
            goal_id: createdResult.goalId,
            goal_created: createdResult.goalCreated,
            kind: resolvedKind,
            title: created.title,
            cron_expr: created.cron_expr,
            next_run_at: created.next_run_at,
            time_zone: tz,
            worker_adapter: routineWorkerAdapter,
            ...(routineTargetAgent ? { target_agent: routineTargetAgent } : {}),
            ...(routineTargetOffline ? { target_agent_currently_offline: true } : {}),
          };
        }

        const expr = cron_expr?.trim();
        if (!expr) {
          return {
            ok: false,
            error:
              'cron_expr (5-field local cron like "30 23 * * *") is required for create_recurring.',
          };
        }

        if (resolvedKind === 'agent' && (permission_mode === 'auto' || isInboundEmail)) {
          return emitRoutineSetupCard({
            mode: 'recurring',
            cron_expr: expr,
            one_shot: false,
          });
        }

        const createdResult = createRoutineWithWatchGoal(ctx.db, {
          threadId: ctx.threadId,
          title: cleanTitle,
          cronExpr: expr,
          sopId: resolvedSopId,
          misfirePolicy: 'run_once',
          nowMs,
          goalId: goal_id ?? null,
          trackInWatch: autoTrackGoal,
          goalTitle: resolvedGoalTitle,
          goalSubtitle: resolvedGoalSubtitle,
          sourceText,
          sourceMessageId,
          config: {
            kind: resolvedKind,
            permission_mode,
            ...(isInboundEmail ? { origin_channel: 'inbound_email' as const } : {}),
            worker_adapter: routineWorkerAdapter,
            ...(routineTargetAgent ? { target_agent: routineTargetAgent } : {}),
            ...(routineRunnerDeviceId ? { runner_device_id: routineRunnerDeviceId } : {}),
            one_shot: false,
            intent: intentText,
            target_thread_id: ctx.threadId,
            time_zone: tz,
            ...(normalizedExpectedRecipients.length > 0
              ? { expected_recipients: normalizedExpectedRecipients }
              : {}),
            ...(normalizedExpectedSites.length > 0
              ? { expected_sites: normalizedExpectedSites }
              : {}),
          },
        });
        if (!createdResult.ok) return { ok: false, error: createdResult.error };
        const created = createdResult.routine;

        ctx.onToolExecuted?.({
          name: 'manage_schedules',
          summary: `立下周期约定：${cleanTitle}`,
          ok: true,
          meta: {
            goal_id: createdResult.goalId,
            goal_created: createdResult.goalCreated,
            one_shot: false,
          },
        });
        ctx.onDeskStateChanged?.();
        ctx.flushEvents();
        return {
          ok: true,
          routine_id: created.id,
          goal_id: createdResult.goalId,
          goal_created: createdResult.goalCreated,
          kind: resolvedKind,
          title: created.title,
          cron_expr: created.cron_expr,
          next_run_at: created.next_run_at,
          time_zone: tz,
          worker_adapter: routineWorkerAdapter,
          ...(routineTargetAgent ? { target_agent: routineTargetAgent } : {}),
          ...(routineTargetOffline ? { target_agent_currently_offline: true } : {}),
        };
      },
    }),
  };
}

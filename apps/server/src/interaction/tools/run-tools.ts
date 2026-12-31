import { createHash } from 'node:crypto';
import { tool, type ToolSet } from 'ai';
import { z } from 'zod';
import {
  AiloraError,
  DelegateWorkerInputSchema,
  RecallRunLogsInputSchema,
  SteerVerificationBriefSchema,
  TOOL_REGISTRY,
  WORKER_ADAPTER_LABELS,
  buildVerificationBrief,
  inferArtifactKindFromMetadata,
  isKnownArtifactKind,
  normalizeEmailRecipientList,
  normalizeOrigin,
  stripInlineMarkdownForPlainTitle,
} from '@ailora/protocol';
import { seedWorkspaceFromPriorRun } from '../../config/workspace-fs.js';
import { CheckpointStore } from '../../approval/index.js';
import { projectModelText } from '../../llm/index.js';
import { appendAuditLog, withImmediateTx } from '../../db/index.js';
import {
  parseRunRecoveryState,
  projectRunFootprint,
  redoInterruptedRun,
  resolveRunDispatch,
  resumeInterruptedRun,
  resumePausedRun,
  updateRunBrief,
  type RunRow,
} from '../../orchestrator/index.js';
import {
  deriveDelegatedTitle,
  inferDelegatedTaskKind,
  latestUserMessageText,
  resolveDelegatedContextRefs,
} from '../tool-helpers.js';
import { recallRunLogs } from '../run-log-recall.js';
import { resolveDelegateRuntimeSelection } from './delegate-runtime.js';
import type { InteractionToolsContext, RunControlResult } from './shared.js';

export function createRunTools(ctx: InteractionToolsContext): {
  readonly delegate_worker: ToolSet[string];
  readonly steer_worker: ToolSet[string];
  readonly inspect_worker: ToolSet[string];
  readonly recall_run_logs: ToolSet[string];
} {
  const readRunOriginChannel = (runId: string): string | null => {
    try {
      const metaRow = ctx.db
        .prepare("SELECT value_json FROM run_context WHERE run_id = ? AND key = 'task_meta'")
        .get(runId) as { value_json?: string } | undefined;
      if (!metaRow?.value_json) return null;
      const parsed = JSON.parse(metaRow.value_json) as Record<string, unknown>;
      return typeof parsed['origin_channel'] === 'string' && parsed['origin_channel']
        ? parsed['origin_channel']
        : null;
    } catch {
      return null;
    }
  };

  /**
   * Historical blocked runs persisted before Batch-3 3A used `status = 'completed'` while
   * recording `acceptance_status IN ('failed', 'env_unavailable')`, a non-null
   * `task_acceptance_state.paused_reason`, or a `blocked_needs_user` handoff. Allow retrying
   * those unfinished blocked runs alongside `failed`/`interrupted`/`cancelled` runs, while
   * keeping genuinely completed deliveries rejected with `ERR_CONFLICT`.
   */
  const isRetryableBlockedCompletedRun = (run: {
    readonly id: string;
    readonly status: string;
    readonly acceptance_status?: string | null | undefined;
  }): boolean => {
    if (run.status !== 'completed') return false;
    if (
      run.acceptance_status === 'passed' ||
      run.acceptance_status === 'verified_pass' ||
      run.acceptance_status === 'surface_only_unverified'
    ) {
      return false;
    }
    if (run.acceptance_status === 'failed' || run.acceptance_status === 'env_unavailable') {
      return true;
    }
    try {
      const pausedRow = ctx.db
        .prepare(
          `SELECT paused_reason FROM task_acceptance_state
           WHERE root_run_id = ? AND paused_reason IS NOT NULL LIMIT 1`,
        )
        .get(run.id) as { paused_reason?: string | null } | undefined;
      if (pausedRow?.paused_reason) return true;
    } catch {
      // Older test harnesses may omit task_acceptance_state.
    }
    try {
      const handoffRow = ctx.db
        .prepare(
          `SELECT status FROM subagent_handoffs
           WHERE run_id = ? ORDER BY rowid DESC LIMIT 1`,
        )
        .get(run.id) as { status?: string } | undefined;
      if (handoffRow?.status === 'blocked_needs_user') return true;
    } catch {
      // Older test harnesses may omit subagent_handoffs.
    }
    return false;
  };

  return {
    delegate_worker: tool({
      description: TOOL_REGISTRY['delegate_worker']!.description,
      inputSchema: DelegateWorkerInputSchema,
      execute: async (input) => {
        const nowIso = new Date().toISOString();
        const userText =
          ctx.sourceText !== undefined
            ? ctx.sourceText.trim()
            : ctx.originChannel === 'inbound_email'
              ? ''
              : latestUserMessageText(ctx.db, ctx.threadId);
        const cleanDelegateText = (value: string): string =>
          projectModelText(value, { stripXmlTags: true }).trim();
        const acceptanceCriteria = (input.acceptance_criteria ?? [])
          .map((criterion) => cleanDelegateText(criterion))
          .filter((criterion) => criterion.length > 0);
        const goal = cleanDelegateText(input.goal.trim()) || '完成任务';
        const normalizedConstraints = (input.constraints ?? [])
          .map((c) => cleanDelegateText(c))
          .filter((c) => c.length > 0);
        const normalizedDeliverables = (input.deliverables ?? []).map((d) => ({
          ...d,
          description: cleanDelegateText(d.description),
        }));
        const normalizedStyleNotes = (input.style_notes ?? [])
          .map((note) => cleanDelegateText(note))
          .filter((note) => note.length > 0)
          .slice(0, 12);
        const normalizedHumanCriteria = (input.human_judgment_criteria ?? [])
          .map((criterion) => cleanDelegateText(criterion))
          .filter((criterion) => criterion.length > 0)
          .slice(0, 24);
        const normalizedHumanCheckpoints = (input.human_checkpoints ?? [])
          .map((cp) => ({
            id: cp.id.trim(),
            kind: cp.kind,
            title: cleanDelegateText(cp.title) || cp.title.trim(),
            ...(cp.prompt !== undefined
              ? { prompt: cleanDelegateText(cp.prompt) || cp.prompt.trim() }
              : {}),
            ...(cp.required !== undefined ? { required: cp.required } : {}),
          }))
          .filter((cp) => cp.id.length > 0 && cp.title.length > 0)
          .slice(0, 8);
        const requestedRole = String((input as { agent_role?: unknown }).agent_role ?? 'worker');
        if (requestedRole === 'coordinator') {
          return {
            ok: false,
            error_code: 'ERR_VALIDATION',
            error:
              'The coordinator role was retired by ADR-0047; delegate_worker only dispatches worker tasks.',
          };
        }
        if (requestedRole !== 'worker') {
          return {
            ok: false,
            error_code: 'ERR_VALIDATION',
            error:
              'Verifier runs are dispatched automatically by the acceptance pipeline against a subject task manifest; main cannot dispatch a standalone verifier.',
          };
        }
        const agentRole = 'worker' as const;
        const runtimeSelectionResult = await resolveDelegateRuntimeSelection(ctx, input);
        if (!runtimeSelectionResult.ok) {
          return {
            ok: false,
            error_code: runtimeSelectionResult.error_code,
            error: runtimeSelectionResult.error,
          };
        }
        const runtimeSelection = runtimeSelectionResult.selection;
        if (ctx.originChannel === 'inbound_email' && runtimeSelection.backend !== 'builtin') {
          return {
            ok: false,
            error_code: 'ERR_POLICY_DENIED',
            error:
              'Inbound email turns can only delegate to the sandboxed built-in worker, not external ACP or A2A runtimes.',
          };
        }
        const workerProfile = runtimeSelection.backend;
        const resolvedContextRefs = resolveDelegatedContextRefs(ctx.db, input.context_refs);
        if (resolvedContextRefs.unresolved.length > 0) {
          return {
            ok: false,
            error_code: 'ERR_VALIDATION',
            error: `无法识别这些收藏引用：${resolvedContextRefs.unresolved.join(', ')}。请在 context_refs 中使用对话里真实存在的完整 lib_ 标识，不要改写或猜测标识。`,
          };
        }
        const contextRefs = resolvedContextRefs.refs;
        const normalizedExpectedRecipients =
          ctx.originChannel === 'inbound_email'
            ? []
            : normalizeEmailRecipientList([input.expected_recipients]);
        const normalizedExpectedSites: string[] = [];
        if (ctx.originChannel !== 'inbound_email') {
          for (const rawSite of input.expected_sites ?? []) {
            const origin = normalizeOrigin(rawSite, { assumeHttps: true });
            if (origin && !normalizedExpectedSites.includes(origin)) {
              normalizedExpectedSites.push(origin);
            }
          }
        }
        let parentRunId: string | null = null;
        if (input.parent_run_id) {
          const parent = ctx.db
            .prepare('SELECT id, thread_id FROM runs WHERE id = ?')
            .get(input.parent_run_id) as { id: string; thread_id: string } | undefined;
          if (!parent || parent.thread_id !== ctx.threadId) {
            return { ok: false, error: '找不到要接续的那个任务。' };
          }
          parentRunId = parent.id;
        }
        // ADR-0040/ADR-0047: `main` dispatches workers at depth 1; the closed two-layer
        // matrix and MAX_SUBAGENT_DEPTH=1 are enforced before any run is created.
        try {
          resolveRunDispatch(ctx.db, {
            parentRunId,
            childRole: agentRole,
            threadId: ctx.threadId,
          });
        } catch (err) {
          if (err instanceof AiloraError) {
            return { ok: false, error_code: err.code, error: err.message };
          }
          throw err;
        }
        const spawnOne = (params: {
          readonly goalText: string;
          readonly runTitle: string;
          readonly appKey?: string | undefined;
          readonly extraCriteria?: readonly string[] | undefined;
        }): {
          readonly runId: string;
          readonly status: string;
          readonly title: string;
          readonly taskKind:
            'general' | 'interactive_app' | 'document' | 'avatar_pack' | 'research';
          readonly deliverableKey?: string | undefined;
        } => {
          const goalText = cleanDelegateText(params.goalText) || goal;
          const appCriteriaRaw = (params.extraCriteria ?? [])
            .map((criterion) => cleanDelegateText(criterion))
            .filter((criterion) => criterion.length > 0);
          const combinedCriteria = [...acceptanceCriteria, ...appCriteriaRaw];
          const deliveryMode = params.appKey ? 'deliverables' : input.delivery_mode;
          const conclusionOnly =
            deliveryMode === 'conclusion_only' &&
            !params.appKey &&
            normalizedDeliverables.length === 0;
          const taskKind = params.appKey
            ? 'interactive_app'
            : conclusionOnly
              ? 'research'
              : inferDelegatedTaskKind({
                  goal: goalText,
                  ...(input.deliverables ? { deliverables: input.deliverables } : {}),
                  ...(input.artifact_kind ? { artifactKind: input.artifact_kind } : {}),
                  ...(input.artifact_kinds ? { artifactKinds: input.artifact_kinds } : {}),
                });
          const isAppLike = Boolean(params.appKey) || taskKind === 'interactive_app';
          const runTitle =
            stripInlineMarkdownForPlainTitle(cleanDelegateText(params.runTitle))
              .replace(/\s+/g, ' ')
              .slice(0, 120)
              .trim() || deriveDelegatedTitle(goalText);
          const briefLines = [goalText];
          if (normalizedConstraints.length > 0) {
            briefLines.push(
              '',
              'Constraints (must not violate):',
              ...normalizedConstraints.map((c) => `- ${c}`),
            );
          }
          // ADR-0116 C6.4: acceptance criteria are stored in `spec.acceptance_criteria` and
          // rendered once in the worker prompt; do not duplicate them inside `spec.intent`.
          if (normalizedStyleNotes.length > 0) {
            briefLines.push(
              '',
              'Style & craft notes (non-blocking guidance):',
              ...normalizedStyleNotes.map((note) => `- ${note}`),
            );
          }
          if (normalizedDeliverables.length > 0) {
            briefLines.push(
              '',
              'Deliverables:',
              ...normalizedDeliverables.map((d) => {
                // ADR-0116 C8.1: omit arbitrary path_hint on app deliverables so main never
                // contradicts the worker's `apps/<deliverable_key>/index.html` contract.
                const includePathHint = Boolean(d.path_hint) && !isAppLike && d.kind !== 'app';
                return `- [${d.kind}] ${d.description}${includePathHint ? ` (path hint: ${d.path_hint})` : ''}`;
              }),
            );
          }
          if (contextRefs.length > 0) {
            briefLines.push('', `Context references: ${contextRefs.join(', ')}`);
          }
          const intent = briefLines.join('\n');
          const idempotencyMaterial = `${goalText}:${params.appKey ?? ''}`;
          const idempotencyKey = `delegate:${ctx.traceId}:${createHash('sha256')
            .update(idempotencyMaterial, 'utf8')
            .digest('hex')
            .slice(0, 16)}`;
          const deliverableKey =
            params.appKey ?? (taskKind === 'interactive_app' ? 'app' : undefined);
          const normalizedArtifactKind =
            !conclusionOnly &&
            typeof input.artifact_kind === 'string' &&
            input.artifact_kind.trim().length > 0
              ? input.artifact_kind.trim()
              : undefined;
          const normalizedArtifactKinds =
            !conclusionOnly && input.artifact_kinds !== undefined
              ? input.artifact_kinds.map((kind) => kind.trim()).filter((kind) => kind.length > 0)
              : undefined;
          const inferredDocumentKind =
            !isAppLike &&
            !conclusionOnly &&
            taskKind === 'document' &&
            normalizedDeliverables.length === 0 &&
            normalizedArtifactKind === undefined &&
            normalizedArtifactKinds === undefined
              ? 'markdown_document'
              : undefined;
          const declaredKinds =
            normalizedArtifactKinds !== undefined && normalizedArtifactKinds.length > 0
              ? normalizedArtifactKinds
              : normalizedArtifactKind !== undefined
                ? [normalizedArtifactKind]
                : [];
          const inferDeliverableKind = (d: (typeof normalizedDeliverables)[number]): string => {
            const explicit = (d.artifact_kind ?? '').trim();
            if (explicit) return explicit;
            const byMeta = inferArtifactKindFromMetadata({
              title: d.description,
              path: d.path_hint,
            });
            if (isKnownArtifactKind(byMeta)) return byMeta;
            if (d.kind === 'report') return 'markdown_document';
            if (d.kind === 'app') return 'static_html';
            return '';
          };
          const artifactKinds = conclusionOnly
            ? []
            : isAppLike
              ? ['static_html']
              : normalizedArtifactKinds !== undefined && normalizedArtifactKinds.length > 0
                ? normalizedArtifactKinds
                : normalizedArtifactKind !== undefined
                  ? [normalizedArtifactKind]
                  : normalizedDeliverables.length > 0
                    ? normalizedDeliverables
                        .map(inferDeliverableKind)
                        .filter((kind) => kind.length > 0)
                    : inferredDocumentKind
                      ? [inferredDocumentKind]
                      : [];
          const deliverableCount = conclusionOnly
            ? 0
            : isAppLike
              ? 1
              : normalizedDeliverables.length > 0
                ? normalizedDeliverables.length
                : declaredKinds.length > 0
                  ? declaredKinds.length
                  : inferredDocumentKind
                    ? 1
                    : 0;
          const routeFlags = isAppLike
            ? { ...(input.route_flags ?? {}), interactive_semantics: true }
            : input.route_flags;
          const verificationBrief = buildVerificationBrief({
            ...(deliveryMode !== undefined ? { deliveryMode } : {}),
            deliverableCount,
            ...(normalizedArtifactKind !== undefined && !isAppLike
              ? { artifactKind: normalizedArtifactKind }
              : {}),
            ...(inferredDocumentKind ? { artifactKind: inferredDocumentKind } : {}),
            ...(artifactKinds.length > 0 ? { artifactKinds } : {}),
            ...(input.external_commitment !== undefined
              ? { externalCommitment: input.external_commitment }
              : {}),
            ...(input.verify_depth !== undefined ? { verifyDepth: input.verify_depth } : {}),
            ...(routeFlags !== undefined ? { flags: routeFlags } : {}),
            ...(normalizedStyleNotes.length > 0 ? { styleNotes: normalizedStyleNotes } : {}),
            ...(normalizedHumanCriteria.length > 0
              ? { humanJudgmentCriteria: normalizedHumanCriteria }
              : {}),
            ...(normalizedHumanCheckpoints.length > 0
              ? { humanCheckpoints: normalizedHumanCheckpoints }
              : {}),
          });

          const spawned = ctx.runStore.spawnRun(
            {
              schema_version: '1.0',
              idempotency_key: idempotencyKey,
              trace_id: ctx.traceId,
              thread_id: ctx.threadId,
              session_key: `ailora:web:${ctx.threadId}`,
              title: runTitle,
              intent,
              acceptance_criteria: combinedCriteria,
              mode: 'react',
              credential_scope: [],
              constraints: {
                max_rounds: 12,
                max_cost_usd: 1.5,
                timeout_ms: 3_600_000,
                durability: 'async',
              },
              input_refs: contextRefs,
              worker_label: WORKER_ADAPTER_LABELS[workerProfile],
              worker_role: parentRunId ? 'subagent' : 'lead',
              agent_role: agentRole,
              ...(parentRunId ? { parent_run_id: parentRunId } : {}),
              verification_brief: verificationBrief,
            },
            nowIso,
          );

          withImmediateTx(ctx.db, () => {
            ctx.db
              .prepare(
                `UPDATE runs
                 SET worker_adapter = ?, acceptance_criteria_json = ?, dispatch_mode = 'auto', updated_at = ?
                 WHERE id = ?`,
              )
              .run(workerProfile, JSON.stringify(combinedCriteria), nowIso, spawned.run.id);

            ctx.db
              .prepare(
                `INSERT INTO run_context (run_id, key, value_json, updated_at)
                 VALUES (?, 'task_meta', ?, ?)
                 ON CONFLICT(run_id, key) DO UPDATE SET value_json = excluded.value_json, updated_at = excluded.updated_at`,
              )
              .run(
                spawned.run.id,
                JSON.stringify({
                  task_kind: taskKind,
                  ...(deliveryMode !== undefined ? { delivery_mode: deliveryMode } : {}),
                  adapter: workerProfile,
                  runtime_backend: workerProfile,
                  ...(runtimeSelection.target_agent
                    ? { target_agent: runtimeSelection.target_agent }
                    : {}),
                  ...(runtimeSelection.runner_device_id
                    ? { runner_device_id: runtimeSelection.runner_device_id }
                    : {}),
                  ...(runtimeSelection.backend === 'acp' && runtimeSelection.profile_id
                    ? { runner_profile_id: runtimeSelection.profile_id }
                    : {}),
                  runner_selection: runtimeSelection,
                  intent,
                  input_refs: contextRefs,
                  ...(ctx.originChannel ? { origin_channel: ctx.originChannel } : {}),
                  ...(normalizedExpectedRecipients.length > 0
                    ? { expected_recipients: normalizedExpectedRecipients }
                    : {}),
                  ...(normalizedExpectedSites.length > 0
                    ? { expected_sites: normalizedExpectedSites }
                    : {}),
                  ...(deliverableKey ? { deliverable_key: deliverableKey } : {}),
                  delegate: {
                    goal: goalText,
                    ...(deliveryMode !== undefined ? { delivery_mode: deliveryMode } : {}),
                    constraints: normalizedConstraints,
                    acceptance_criteria: combinedCriteria,
                    ...(normalizedStyleNotes.length > 0
                      ? { style_notes: normalizedStyleNotes }
                      : {}),
                    deliverables: normalizedDeliverables,
                    context_refs: contextRefs,
                    agent_role: agentRole,
                    parent_run_id: parentRunId,
                    runtime_selection: runtimeSelection,
                    verification_brief: verificationBrief,
                    ...(params.appKey ? { project_app_key: params.appKey } : {}),
                  },
                }),
                nowIso,
              );
            appendAuditLog(ctx.db, {
              actor: 'interaction:delegate_worker',
              plane: 'orchestrator',
              action: 'worker.runtime.selected',
              targetRef: spawned.run.id,
              metadata: {
                run_id: spawned.run.id,
                backend: runtimeSelection.backend,
                target_agent: runtimeSelection.target_agent,
                profile_id: runtimeSelection.profile_id,
                runner_device_id: runtimeSelection.runner_device_id,
                reason: runtimeSelection.reason,
              },
              timestamp: nowIso,
            });
          });

          ctx.onProgress?.({
            threadId: ctx.threadId,
            runId: spawned.run.id,
            state: 'working',
            reason: 'run_dispatched',
            isRoot: !parentRunId,
          });

          return {
            runId: spawned.run.id,
            status: spawned.run.status,
            title: runTitle,
            taskKind,
            ...(deliverableKey ? { deliverableKey } : {}),
          };
        };

        const projectApps = input.project_apps;
        const retryOfRunId = input.retry_of_run_id?.trim();
        let retrySourceRun:
          | {
              readonly id: string;
              readonly thread_id: string;
              readonly status: string;
              readonly agent_role: string;
              readonly recovery_state_json: string | null;
              readonly acceptance_status?: string | null | undefined;
            }
          | undefined;
        if (retryOfRunId) {
          if (projectApps && projectApps.length > 0) {
            return {
              ok: false,
              error_code: 'ERR_VALIDATION',
              error:
                'retry_of_run_id targets a single prior worker run and cannot be combined with project_apps[].',
            };
          }
          const candidate = ctx.db
            .prepare(
              'SELECT id, thread_id, status, agent_role, recovery_state_json, acceptance_status FROM runs WHERE id = ?',
            )
            .get(retryOfRunId) as
            | {
                id: string;
                thread_id: string;
                status: string;
                agent_role: string;
                recovery_state_json: string | null;
                acceptance_status: string | null;
              }
            | undefined;
          if (
            !candidate ||
            candidate.thread_id !== ctx.threadId ||
            candidate.agent_role !== 'worker'
          ) {
            return {
              ok: false,
              error_code: 'ERR_NOT_FOUND',
              error: `找不到当前对话中可复用的历史任务「${retryOfRunId}」。`,
            };
          }
          const canRetryCandidate =
            ['failed', 'interrupted', 'cancelled'].includes(candidate.status) ||
            isRetryableBlockedCompletedRun(candidate);
          if (!canRetryCandidate) {
            return {
              ok: false,
              error_code: 'ERR_CONFLICT',
              error: `任务「${retryOfRunId}」当前状态为 ${candidate.status}，retry_of_run_id 仅用于失败、中断、阻塞或已取消的任务重试。`,
            };
          }
          if (
            ctx.originChannel === 'inbound_email' &&
            readRunOriginChannel(candidate.id) !== 'inbound_email'
          ) {
            return {
              ok: false,
              error_code: 'ERR_POLICY_DENIED',
              error:
                'Inbound email turns cannot retry or seed workspaces from interactive Desk runs.',
            };
          }
          retrySourceRun = candidate;
        }
        if (projectApps && projectApps.length > 0) {
          const seenKeys = new Set<string>();
          for (const app of projectApps) {
            const key = app.key.trim().toLowerCase();
            if (seenKeys.has(key)) {
              return { ok: false, error: `Duplicate project_apps key "${app.key}".` };
            }
            seenKeys.add(key);
          }
          // On inbound_email turns, never append raw unwrapped email display text into worker goals.
          const sharedUserRequest =
            ctx.originChannel === 'inbound_email'
              ? ''
              : cleanDelegateText(userText).slice(0, 1_200).trim();
          const spawnedApps = projectApps.map((app) => {
            const appOwnGoal = cleanDelegateText(app.goal.trim()) || '完成任务';
            const appGoal =
              sharedUserRequest && !appOwnGoal.includes(sharedUserRequest)
                ? `${appOwnGoal}\n\nOriginal user request (shared context):\n${sharedUserRequest}`
                : appOwnGoal;
            return spawnOne({
              goalText: appGoal,
              runTitle: app.title.trim().slice(0, 64),
              appKey: app.key,
              ...(app.acceptance_criteria ? { extraCriteria: app.acceptance_criteria } : {}),
            });
          });
          ctx.onToolExecuted?.({
            name: 'delegate_worker',
            summary: `交办 ${spawnedApps.length} 个应用任务`,
            ok: true,
            meta: { run_ids: spawnedApps.map((a) => a.runId), task_kind: 'interactive_app' },
          });
          ctx.flushEvents();
          ctx.onRunSpawned?.();
          const alreadyAcknowledgedToUser = ctx.hasEmittedVisibleTextBeforeTool?.() === true;
          return {
            ok: true,
            project_apps: true,
            run_id: spawnedApps[0]!.runId,
            run_ids: spawnedApps.map((a) => a.runId),
            runs: spawnedApps.map((a) => ({
              run_id: a.runId,
              status: a.status,
              title: a.title,
              deliverable_key: a.deliverableKey,
              adapter: workerProfile,
              runtime_backend: workerProfile,
              agent_role: agentRole,
            })),
            title: spawnedApps[0]!.title,
            adapter: workerProfile,
            runtime_backend: workerProfile,
            ...(runtimeSelection.target_agent
              ? { target_agent: runtimeSelection.target_agent }
              : {}),
            ...(alreadyAcknowledgedToUser ? { already_acknowledged_to_user: true } : {}),
          };
        }

        const spawnedSingle = spawnOne({
          goalText: goal,
          runTitle: deriveDelegatedTitle(goal),
        });
        let seededWorkspace = false;
        if (retrySourceRun) {
          let sourceHasActiveJobs = false;
          try {
            sourceHasActiveJobs = Boolean(
              ctx.db
                .prepare(
                  `SELECT 1 AS active FROM sandbox_jobs
                   WHERE run_id = ? AND status IN ('starting', 'running') LIMIT 1`,
                )
                .get(retrySourceRun.id),
            );
          } catch {
            sourceHasActiveJobs = false;
          }
          const seedResult = seedWorkspaceFromPriorRun({
            dataDir: ctx.dataDir,
            sourceRunId: retrySourceRun.id,
            targetRunId: spawnedSingle.runId,
            mode: 'full',
            sourceHasActiveJobs,
          });
          seededWorkspace = seedResult.seeded;
          withImmediateTx(ctx.db, () => {
            let prevRecovery: Record<string, unknown> = {};
            if (retrySourceRun.recovery_state_json) {
              try {
                const parsed = JSON.parse(retrySourceRun.recovery_state_json) as unknown;
                if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
                  prevRecovery = parsed as Record<string, unknown>;
                }
              } catch {
                prevRecovery = {};
              }
            }
            ctx.db.prepare('UPDATE runs SET recovery_state_json = ? WHERE id = ?').run(
              JSON.stringify({
                ...prevRecovery,
                redone_as_run_id: spawnedSingle.runId,
                redone_at: nowIso,
              }),
              retrySourceRun.id,
            );
            ctx.db
              .prepare(
                `INSERT INTO run_context (run_id, key, value_json, updated_at)
                 VALUES (?, 'workspace_seed', ?, ?)
                 ON CONFLICT(run_id, key) DO UPDATE SET value_json = excluded.value_json, updated_at = excluded.updated_at`,
              )
              .run(
                spawnedSingle.runId,
                JSON.stringify({
                  source_run_id: retrySourceRun.id,
                  ...seedResult,
                  seeded_at: nowIso,
                }),
                nowIso,
              );
            appendAuditLog(ctx.db, {
              actor: 'interaction:delegate_worker',
              plane: 'orchestrator',
              action: 'worker.workspace.seeded',
              targetRef: spawnedSingle.runId,
              metadata: {
                run_id: spawnedSingle.runId,
                source_run_id: retrySourceRun.id,
                seeded: seedResult.seeded,
                copied_files: seedResult.copiedFiles,
                copied_symlinks: seedResult.copiedSymlinks,
                copied_bytes: seedResult.copiedBytes,
                skipped_unsafe_symlinks: seedResult.skippedUnsafeSymlinks,
              },
              timestamp: nowIso,
            });
          });
        }
        ctx.onToolExecuted?.({
          name: 'delegate_worker',
          summary: `交办台下处理：${spawnedSingle.title}`,
          ok: true,
          meta: {
            run_id: spawnedSingle.runId,
            task_kind: spawnedSingle.taskKind,
            ...(retrySourceRun
              ? { retry_of_run_id: retrySourceRun.id, workspace_seeded: seededWorkspace }
              : {}),
          },
        });
        ctx.flushEvents();
        ctx.onRunSpawned?.();

        const alreadyAcknowledgedToUser = ctx.hasEmittedVisibleTextBeforeTool?.() === true;
        return {
          ok: true,
          run_id: spawnedSingle.runId,
          status: spawnedSingle.status,
          title: spawnedSingle.title,
          adapter: workerProfile,
          runtime_backend: workerProfile,
          ...(runtimeSelection.target_agent ? { target_agent: runtimeSelection.target_agent } : {}),
          agent_role: agentRole,
          ...(retrySourceRun
            ? { retry_of_run_id: retrySourceRun.id, workspace_seeded: seededWorkspace }
            : {}),
          ...(alreadyAcknowledgedToUser ? { already_acknowledged_to_user: true } : {}),
        };
      },
    }),

    steer_worker: tool({
      description: TOOL_REGISTRY['steer_worker']!.description,
      inputSchema: z.object({
        run_id: z.string().min(1).optional(),
        action: z.enum(['steer', 'cancel', 'pause', 'resume', 'redo']).default('steer'),
        instruction: z.string().max(2000).optional(),
        acceptance_criteria: z.array(z.string().min(1).max(500)).max(24).optional(),
        verification_brief: SteerVerificationBriefSchema.optional(),
      }),
      execute: async ({
        run_id,
        action,
        instruction,
        acceptance_criteria,
        verification_brief: rawVerificationBrief,
      }) => {
        let verification_brief: ReturnType<typeof SteerVerificationBriefSchema.parse> | undefined;
        if (rawVerificationBrief !== undefined) {
          const parsedBrief = SteerVerificationBriefSchema.safeParse(rawVerificationBrief);
          if (!parsedBrief.success) {
            return {
              ok: false,
              error: `Invalid verification_brief: ${parsedBrief.error.issues[0]?.message ?? 'schema mismatch'}`,
            };
          }
          verification_brief = parsedBrief.data;
        }
        const actionableStatuses = [
          'queued',
          'running',
          'awaiting_approval',
          'awaiting_user',
          'paused',
          'interrupted',
        ];
        const hasBriefUpdate =
          acceptance_criteria !== undefined || verification_brief !== undefined;
        let target: RunRow | undefined;
        if (run_id) {
          target = ctx.db
            .prepare(
              "SELECT * FROM runs WHERE id = ? AND thread_id = ? AND agent_role <> 'verifier'",
            )
            .get(run_id, ctx.threadId) as RunRow | undefined;
          if (!target) {
            return {
              ok: false,
              error: `任务「${run_id}」不属于当前对话，或不存在。`,
            };
          }
        } else {
          const rawActive = ctx.db
            .prepare(
              `SELECT * FROM runs
               WHERE thread_id = ? AND parent_run_id IS NULL
                 AND agent_role <> 'verifier'
                 AND status IN ('queued', 'running', 'awaiting_approval', 'awaiting_user', 'paused', 'interrupted')
               ORDER BY updated_at DESC LIMIT 10`,
            )
            .all(ctx.threadId) as unknown as RunRow[];
          const active =
            ctx.originChannel === 'inbound_email'
              ? rawActive.filter((r) => readRunOriginChannel(r.id) === 'inbound_email')
              : rawActive;
          if (active.length === 0 && action === 'redo') {
            const rawRedoCandidates = ctx.db
              .prepare(
                `SELECT * FROM runs
                 WHERE thread_id = ? AND parent_run_id IS NULL
                   AND agent_role = 'worker'
                   AND status IN ('failed', 'completed')
                 ORDER BY updated_at DESC LIMIT 20`,
              )
              .all(ctx.threadId) as unknown as RunRow[];
            const failed = rawRedoCandidates.filter((r) => {
              if (r.status !== 'failed' && !isRetryableBlockedCompletedRun(r)) {
                return false;
              }
              if (
                ctx.originChannel === 'inbound_email' &&
                readRunOriginChannel(r.id) !== 'inbound_email'
              ) {
                return false;
              }
              if (!r.recovery_state_json) return true;
              try {
                const parsed = JSON.parse(r.recovery_state_json) as { redone_as_run_id?: unknown };
                return !(
                  typeof parsed.redone_as_run_id === 'string' &&
                  parsed.redone_as_run_id.trim().length > 0
                );
              } catch {
                return true;
              }
            });
            if (failed.length === 1) {
              target = failed[0];
            } else if (failed.length > 1) {
              return {
                ok: false,
                ambiguous: true,
                error:
                  '当前对话有多个失败任务。请指定 run_id，或先向用户确认要重试哪一个，不要猜测。',
                active_runs: failed.map((r) => ({
                  run_id: r.id,
                  title: r.title,
                  status: r.status,
                })),
              };
            }
          }
          if (!target && active.length === 0) {
            return { ok: false, error: '当前对话没有正在进行、排队或中断的后台任务。' };
          }
          if (!target && active.length > 1) {
            return {
              ok: false,
              ambiguous: true,
              error:
                '当前有多个进行中或中断的任务。请指定 run_id，或先向用户确认要操作哪一个，不要猜测。',
              active_runs: active.map((r) => ({
                run_id: r.id,
                title: r.title,
                status: r.status,
              })),
            };
          }
          if (!target) target = active[0];
        }

        if (!target) {
          return { ok: false, error: '当前对话没有正在进行、排队或中断的后台任务。' };
        }
        if (
          ctx.originChannel === 'inbound_email' &&
          readRunOriginChannel(target.id) !== 'inbound_email'
        ) {
          return {
            ok: false,
            error_code: 'ERR_POLICY_DENIED',
            run_id: target.id,
            action,
            error:
              'Inbound email turns cannot steer, pause, cancel, resume, or redo interactive Desk runs.',
          };
        }

        const nowIso = new Date().toISOString();
        const trimmedInstruction = instruction?.trim();
        if (action !== 'steer' && hasBriefUpdate) {
          return {
            ok: false,
            run_id: target.id,
            action,
            error: 'acceptance_criteria 和 verification_brief 只能与 action="steer" 一起使用。',
          };
        }
        if (
          (action === 'pause' || action === 'resume' || action === 'redo') &&
          target.status === 'awaiting_user'
        ) {
          return {
            ok: false,
            run_id: target.id,
            action,
            error: '任务正在等你确认检查点，请先处理待确认的检查点。',
          };
        }
        if (
          action === 'resume' &&
          target.status === 'interrupted' &&
          new CheckpointStore(ctx.db).hasPendingForRun(target.id)
        ) {
          return {
            ok: false,
            run_id: target.id,
            action,
            error: '任务正在等你确认检查点，请先通过检查点裁决后继续。',
          };
        }
        if (action === 'pause' || action === 'resume' || action === 'redo') {
          const mode = action === 'redo' ? 'redo' : 'resume';
          let result: RunControlResult;
          if (ctx.runControl) {
            result =
              action === 'pause'
                ? await ctx.runControl({ runId: target.id, action: 'pause' })
                : await ctx.runControl({
                    runId: target.id,
                    action: 'resume',
                    mode,
                    ...(trimmedInstruction ? { instruction: trimmedInstruction } : {}),
                  });
          } else if (action === 'pause') {
            if (target.status === 'paused') {
              result = { ok: true, status: 'paused' };
            } else if (target.status === 'queued') {
              const paused = ctx.runStore.transitionRun(target.id, 'paused', {
                reason: 'user_paused',
                nextStep: 'resume_worker',
                checkpointState: { paused_reason: 'user_paused', paused_at: nowIso },
                nowIso,
              });
              result = { ok: true, status: paused.status };
            } else if (target.status === 'running') {
              result = {
                ok: false,
                error: '运行控制服务尚未连接，无法安全暂停正在执行的任务。',
              };
            } else {
              result = {
                ok: false,
                error: `任务「${target.title}」当前状态为 ${target.status}，无法暂停。`,
              };
            }
          } else if (action === 'redo') {
            if (
              target.status !== 'interrupted' &&
              target.status !== 'failed' &&
              !isRetryableBlockedCompletedRun(target)
            ) {
              result = {
                ok: false,
                error: `任务「${target.title}」当前状态为 ${target.status}，无法重新开始。`,
              };
            } else {
              try {
                const redone = await redoInterruptedRun({
                  db: ctx.db,
                  store: ctx.runStore,
                  runId: target.id,
                  dataDir: ctx.dataDir,
                  ...(trimmedInstruction ? { instruction: trimmedInstruction } : {}),
                  nowIso,
                  ...(ctx.quiesceRunSandboxJobs
                    ? { quiesceRunSandboxJobs: ctx.quiesceRunSandboxJobs }
                    : {}),
                });
                result = {
                  ok: true,
                  status: redone.newRun.status,
                  run_id: redone.newRun.id,
                  source_run_id: target.id,
                  mode: 'redo',
                };
              } catch (err) {
                result = {
                  ok: false,
                  error: err instanceof Error ? err.message : '重新开始任务失败。',
                };
              }
            }
          } else if (target.status === 'interrupted') {
            try {
              const resumed = resumeInterruptedRun({
                db: ctx.db,
                store: ctx.runStore,
                runId: target.id,
                ...(trimmedInstruction ? { instruction: trimmedInstruction } : {}),
                nowIso,
              });
              result = {
                ok: true,
                status: resumed.status,
                run_id: resumed.id,
                source_run_id: target.id,
                mode: 'resume',
              };
            } catch (err) {
              result = {
                ok: false,
                error: err instanceof Error ? err.message : '继续任务失败。',
              };
            }
          } else if (target.status === 'paused') {
            const resumed = resumePausedRun({
              db: ctx.db,
              store: ctx.runStore,
              runId: target.id,
              ...(trimmedInstruction ? { instruction: trimmedInstruction } : {}),
              nowIso,
            });
            result = { ok: true, status: resumed.status, run_id: target.id, mode: 'resume' };
          } else if (target.status === 'running' || target.status === 'queued') {
            result = { ok: true, status: target.status };
          } else {
            result = {
              ok: false,
              error: `任务「${target.title}」当前状态为 ${target.status}，无法继续。`,
            };
          }
          if (!result.ok) {
            return {
              ok: false,
              run_id: target.id,
              action,
              error: result.error ?? '任务控制失败。',
            };
          }
          withImmediateTx(ctx.db, () => {
            appendAuditLog(ctx.db, {
              actor: 'user',
              plane: 'interaction',
              action: `worker.${action}`,
              targetRef: target!.id,
              metadata: {
                via: 'steer_worker',
                ...(action === 'pause' ? {} : { mode }),
                ...(result.run_id ? { result_run_id: result.run_id } : {}),
              },
              timestamp: nowIso,
            });
          });
          ctx.onToolExecuted?.({
            name: 'steer_worker',
            summary: `${action === 'pause' ? '暂停任务' : action === 'redo' ? '重新开始任务' : '继续任务'}：${target.title}`,
            ok: true,
          });
          ctx.flushEvents();
          if (action === 'resume' || action === 'redo') ctx.onRunSpawned?.();
          if (action === 'pause') {
            ctx.onProgress?.({
              threadId: ctx.threadId,
              runId: target.id,
              state: 'idle',
              reason: 'run_paused',
              terminal: true,
              isRoot: !target.parent_run_id,
            });
          } else if (action === 'redo') {
            ctx.onProgress?.({
              threadId: ctx.threadId,
              runId: target.id,
              state: 'idle',
              reason: 'run_redone',
              terminal: true,
              isRoot: !target.parent_run_id,
            });
            ctx.onProgress?.({
              threadId: ctx.threadId,
              runId: result.run_id ?? target.id,
              state: 'working',
              reason: 'run_redo_started',
              isRoot: !target.parent_run_id,
            });
          } else {
            ctx.onProgress?.({
              threadId: ctx.threadId,
              runId: result.run_id ?? target.id,
              state: 'working',
              reason: 'run_resumed',
              isRoot: !target.parent_run_id,
            });
          }
          return {
            ok: true,
            run_id: result.run_id ?? target.id,
            source_run_id: target.id,
            ...(result.mode ? { mode: result.mode } : {}),
            action,
            title: target.title,
            status: result.status ?? target.status,
          };
        }

        if (!actionableStatuses.includes(target.status)) {
          return {
            ok: false,
            error: `任务「${target.title}」当前状态为 ${target.status}，已经不在进行中，无法${action === 'cancel' ? '取消' : '补充指引'}。如需修改已交付成果，请用 delegate_worker 并传 context_refs 创建新的任务。`,
          };
        }
        if (action === 'steer' && (!instruction || !instruction.trim()) && !hasBriefUpdate) {
          return {
            ok: false,
            error:
              'instruction, acceptance_criteria, or verification_brief is required when action is "steer".',
          };
        }

        if (action === 'cancel') {
          const stopRun = async (runIdToStop: string): Promise<void> => {
            if (ctx.runControl) {
              try {
                const result = await ctx.runControl({ runId: runIdToStop, action: 'cancel' });
                if (result.ok) return;
              } catch {
                // Fall back to the store-level stop below.
              }
            }
            ctx.runStore.requestExplicitStop(runIdToStop);
            await ctx.quiesceRunSandboxJobs?.([runIdToStop]);
          };
          await stopRun(target.id);
          const descendantRows = ctx.db
            .prepare(
              `WITH RECURSIVE run_tree(id) AS (
                 SELECT id FROM runs WHERE parent_run_id = ?
                 UNION ALL
                 SELECT r.id FROM runs r JOIN run_tree t ON r.parent_run_id = t.id
               )
               SELECT id FROM run_tree`,
            )
            .all(target.id) as Array<{ id: string }>;
          for (const child of descendantRows) {
            try {
              await stopRun(child.id);
            } catch {
              // Ignore already-terminal children
            }
            ctx.onProgress?.({
              threadId: ctx.threadId,
              runId: child.id,
              state: 'idle',
              reason: 'explicit_stop_child',
              terminal: true,
              isRoot: false,
            });
          }
          ctx.onProgress?.({
            threadId: ctx.threadId,
            runId: target.id,
            state: 'idle',
            reason: 'explicit_stop',
            terminal: true,
            isRoot: !target.parent_run_id,
          });
        }

        if (action === 'steer') {
          try {
            const updated = updateRunBrief({
              db: ctx.db,
              runId: target.id,
              cause: 'steer',
              createdBy: 'main',
              ...(acceptance_criteria !== undefined
                ? { acceptanceCriteria: acceptance_criteria }
                : {}),
              ...(verification_brief !== undefined
                ? { verificationBrief: verification_brief }
                : {}),
              ...(trimmedInstruction ? { instruction: trimmedInstruction } : {}),
              nowIso,
              via: 'steer_worker',
              auditActor: 'user',
              auditPlane: 'interaction',
              auditAction: 'worker.steer',
            });
            ctx.onToolExecuted?.({
              name: 'steer_worker',
              summary: `补充指引：${target.title}`,
              ok: true,
            });
            ctx.flushEvents();
            ctx.onRunSpawned?.();
            return {
              ok: true,
              run_id: target.id,
              signal_id: updated.signal_id,
              action: 'steer',
              title: target.title,
              brief_version: updated.version,
              acknowledged: false,
              pending: true,
              verification_route: updated.routeDecision.route,
              route_rule_id: updated.routeDecision.matched_rule_id,
              ...(updated.route_downgrade_prevented ? { route_downgrade_prevented: true } : {}),
            };
          } catch (err) {
            return {
              ok: false,
              run_id: target.id,
              action,
              error: err instanceof Error ? err.message : '更新任务要求失败。',
            };
          }
        }

        withImmediateTx(ctx.db, () => {
          appendAuditLog(ctx.db, {
            actor: 'user',
            plane: 'interaction',
            action: `worker.${action}`,
            targetRef: target!.id,
            timestamp: nowIso,
          });
        });

        ctx.onToolExecuted?.({
          name: 'steer_worker',
          summary: `${action === 'cancel' ? '停下任务' : '补充指引'}：${target.title}`,
          ok: true,
        });
        ctx.flushEvents();
        ctx.onRunSpawned?.();
        return {
          ok: true,
          run_id: target.id,
          action,
          title: target.title,
        };
      },
    }),

    inspect_worker: tool({
      description: TOOL_REGISTRY['inspect_worker']!.description,
      inputSchema: z.object({
        scope: z.enum(['runs', 'desk', 'all']).default('all'),
        run_id: z.string().optional(),
      }),
      execute: async ({ scope, run_id }) => {
        const result: Record<string, unknown> = {};
        if (scope === 'runs' || scope === 'all') {
          const runsRaw = (
            run_id
              ? ctx.db
                  .prepare(
                    `SELECT id, title, status, worker_adapter, worker_id, worker_label, worker_role,
                            plan_version, acceptance_status, summary_md, recovery_state_json, updated_at
                     FROM runs WHERE id = ? AND thread_id = ?
                       AND agent_role <> 'verifier'`,
                  )
                  .all(run_id, ctx.threadId)
              : ctx.db
                  .prepare(
                    `SELECT id, title, status, worker_adapter, worker_id, worker_label, worker_role,
                            plan_version, acceptance_status, summary_md, recovery_state_json, updated_at
                     FROM runs WHERE thread_id = ? AND agent_role <> 'verifier'
                     ORDER BY updated_at DESC LIMIT 12`,
                  )
                  .all(ctx.threadId)
          ) as Array<Record<string, unknown>>;
          const runs = runsRaw.map((row) => {
            const { recovery_state_json, ...rest } = row;
            const recoveryState = parseRunRecoveryState(
              typeof recovery_state_json === 'string' ? recovery_state_json : null,
            );
            return {
              ...rest,
              ...(Object.keys(recoveryState).length > 0 ? { recovery_state: recoveryState } : {}),
            };
          });
          const visibleRunId = run_id && runs.length > 0 ? run_id : undefined;
          const steps = visibleRunId
            ? ctx.db
                .prepare(
                  'SELECT name, capability, status, finished_at FROM run_steps WHERE run_id = ? ORDER BY step_index ASC',
                )
                .all(visibleRunId)
            : [];
          result['runs'] = runs;
          if (steps.length > 0) {
            result['steps'] = steps;
          }
          if (visibleRunId) {
            const footprint = projectRunFootprint(ctx.db, visibleRunId);
            if (footprint) {
              result['plan'] = {
                has_plan: footprint.has_plan,
                plan_version: footprint.plan_version,
                progress: footprint.plan,
                worker: footprint.worker,
                workers: footprint.workers,
                steps: footprint.steps,
                child_runs: footprint.child_runs,
              };
            }
          }
        }
        if (scope === 'desk' || scope === 'all') {
          result['goals'] = ctx.db
            .prepare(
              "SELECT id, title, subtitle, status FROM goals WHERE status = 'active' AND thread_id = ? ORDER BY updated_at DESC LIMIT 20",
            )
            .all(ctx.threadId);
          result['routines'] = ctx.db
            .prepare(
              'SELECT id, title, cron_expr, sop_id, enabled, next_run_at FROM routines WHERE thread_id = ? ORDER BY enabled DESC, created_at DESC LIMIT 20',
            )
            .all(ctx.threadId);
          result['boards'] = ctx.db
            .prepare(
              'SELECT id, title, slug, pinned_to_rail FROM boards WHERE deleted_at IS NULL ORDER BY updated_at DESC LIMIT 15',
            )
            .all();
          result['collection'] = ctx.db
            .prepare(
              'SELECT id, title, artifact_kind, mime_type, bytes FROM library_items WHERE deleted_at IS NULL ORDER BY created_at DESC LIMIT 20',
            )
            .all();
          try {
            result['email_accounts'] = ctx.db
              .prepare(
                `SELECT id, provider, address, display_name, inbound_enabled,
                        CASE WHEN webhook_secret_handle IS NOT NULL THEN 1 ELSE 0 END AS webhook_secret_configured,
                        bound_owner_emails_json, owner_auto_route
                 FROM email_accounts
                 ORDER BY created_at DESC
                 LIMIT 10`,
              )
              .all();
          } catch {
            result['email_accounts'] = [];
          }
          const sanitizeInspectToken = (
            raw: string | null | undefined,
            fallback: string,
          ): string => {
            const trimmed = typeof raw === 'string' ? raw.trim() : '';
            return /^[a-z0-9._:-]{1,64}$/i.test(trimmed) ? trimmed : fallback;
          };
          const sanitizeInspectMcpName = (
            raw: string | null | undefined,
            fallbackKey: string,
          ): string => {
            const trimmed = typeof raw === 'string' ? raw.trim() : '';
            if (/^[A-Za-z0-9._:@/-]{1,64}$/.test(trimmed)) return trimmed;
            const cleaned = fallbackKey
              .trim()
              .replace(/[^A-Za-z0-9._:@/-]/g, '_')
              .slice(0, 64);
            return cleaned || 'mcp_server';
          };
          try {
            const mcpRows = ctx.db
              .prepare(
                `SELECT c.component_key, c.display_name, c.config_json
                 FROM plugin_components c
                 JOIN plugins p ON p.name = c.plugin_name
                 WHERE p.enabled = 1
                   AND c.component_type = 'mcp'
                   AND c.enabled = 1
                   AND c.approval_state = 'approved'
                   AND c.approved_digest IS NOT NULL
                   AND c.approved_digest = c.digest
                   AND c.status NOT IN ('invalid', 'unsupported', 'quarantined', 'unavailable', 'needs_approval')
                 ORDER BY c.updated_at DESC
                 LIMIT 20`,
              )
              .all() as Array<{
              component_key: string;
              display_name: string | null;
              config_json: string;
            }>;
            result['mcp_servers'] = mcpRows.map((row) => {
              let rawName: string | null | undefined = row.display_name;
              try {
                const cfg = JSON.parse(row.config_json) as { name?: unknown };
                if (typeof cfg.name === 'string' && cfg.name.trim()) rawName = cfg.name;
              } catch {
                // fallback
              }
              return {
                name: sanitizeInspectMcpName(rawName, row.component_key),
                key: sanitizeInspectMcpName(row.component_key, 'mcp_server'),
              };
            });
          } catch {
            result['mcp_servers'] = [];
          }
          const pendingApprovalRows = ctx.db
            .prepare(
              `SELECT id, connector, use_case, created_at
               FROM approvals
               WHERE status = 'pending' AND dismissed_at IS NULL
               ORDER BY created_at DESC
               LIMIT 10`,
            )
            .all() as Array<{
            id: string;
            connector: string;
            use_case: string;
            created_at: string;
          }>;
          result['pending_approvals'] = pendingApprovalRows.map((a) => ({
            id: sanitizeInspectToken(a.id, 'approval'),
            connector: sanitizeInspectToken(a.connector, 'custom'),
            use_case: sanitizeInspectToken(a.use_case, 'custom'),
            created_at: a.created_at,
          }));
        }
        return { ok: true, ...result };
      },
    }),

    recall_run_logs: tool({
      description: TOOL_REGISTRY['recall_run_logs']!.description,
      inputSchema: RecallRunLogsInputSchema,
      execute: async (rawInput) => {
        const parsed = RecallRunLogsInputSchema.safeParse(rawInput);
        if (!parsed.success) {
          return {
            ok: false,
            error_code: 'ERR_VALIDATION',
            error: 'Invalid recall_run_logs parameters',
            retryable: false,
            count: 0,
            logs: [],
          };
        }
        try {
          return recallRunLogs({
            db: ctx.db,
            threadId: ctx.threadId,
            ...(parsed.data.run_id ? { runId: parsed.data.run_id } : {}),
            ...(parsed.data.query ? { query: parsed.data.query } : {}),
            ...(parsed.data.status ? { status: parsed.data.status } : {}),
            ...(parsed.data.after ? { after: parsed.data.after } : {}),
            ...(parsed.data.before ? { before: parsed.data.before } : {}),
            limit: parsed.data.limit,
            scope: parsed.data.scope,
          });
        } catch {
          return {
            ok: false,
            error_code: 'ERR_RECALL_RUN_LOGS',
            error: 'Run log recall unavailable',
            retryable: true,
            count: 0,
            logs: [],
          };
        }
      },
    }),
  };
}

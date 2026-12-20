import { createHash } from 'node:crypto';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import {
  AiloraError,
  HumanCheckpointRequestSchema,
  normalizeRunnerArtifactPath,
  wrapUntrustedExternalContent,
  type AgentProfileCard,
  type RunnerPermissionRequest,
  type WorkerRuntimeEvent,
} from '@ailora/protocol';
import { prepareSandboxWorkspaceDir, resolveSafeDataPath } from '../config/workspace-fs.js';
import { projectModelText } from '../llm/projection.js';
import { appendAuditLog } from '../db/index.js';
import { assertNoWorkspaceSymlinkPath } from './workspace-safety.js';
import type {
  WorkerDeliverable,
  WorkerExecutionContext,
  WorkerRunResult,
  WorkerTaskSpec,
} from './adapter.js';
import type { WorkerRuntimeBackend } from './runtime.js';

export interface AcpRunnerStagedArtifact {
  readonly path: string;
  readonly title: string;
  readonly artifactKind:
    'markdown' | 'table' | 'code_diff' | 'mermaid' | 'html_preview' | 'media' | 'file';
  readonly mimeType: string;
  readonly bytes: number;
  readonly sha256: string;
  readonly stagingRelPath: string;
  readonly absolutePath: string;
}

export type AcpRunnerDispatchOutcome =
  | {
      readonly kind: 'permission_request';
      readonly dispatchId: string;
      readonly request: RunnerPermissionRequest;
    }
  | {
      readonly kind: 'completed';
      readonly dispatchId: string;
      readonly summary: string;
      readonly artifacts: readonly AcpRunnerStagedArtifact[];
    }
  | {
      readonly kind: 'failed';
      readonly dispatchId: string;
      readonly code: string;
      readonly message: string;
      readonly artifacts: readonly AcpRunnerStagedArtifact[];
    }
  | {
      readonly kind: 'cancelled';
      readonly dispatchId: string;
      readonly reason?: string | undefined;
      readonly artifacts: readonly AcpRunnerStagedArtifact[];
    };

export interface AcpRunnerChoice {
  readonly deviceId: string;
  readonly deviceName: string;
  readonly online: boolean;
  readonly profile: AgentProfileCard;
  readonly allowedWorkspaces: readonly string[];
}

/** Narrow structural port exposed by server-orchestrator without violating server-worker imports. */
export interface AcpRunnerRegistryPort {
  listChoices(): AcpRunnerChoice[];
  listProfiles(): AgentProfileCard[];
  makeDispatchId(input: {
    readonly runId: string;
    readonly briefVersion?: number | undefined;
    readonly repairIdempotencyKey?: string | undefined;
  }): string;
  pendingPermissionFor(dispatchId: string): RunnerPermissionRequest | null;
  resumePermission(
    dispatchId: string,
    decision: 'approved' | 'rejected' | 'changes_requested',
    comment?: string,
    options?: { readonly signal?: AbortSignal | undefined },
  ): Promise<AcpRunnerDispatchOutcome>;
  dispatch(
    deviceId: string,
    input: {
      readonly runId: string;
      readonly dispatchId?: string | undefined;
      readonly profileId: string;
      readonly title: string;
      readonly intent: string;
      readonly acceptanceCriteria: readonly string[];
      readonly timeoutMs: number;
      readonly maxCostUsd?: number | undefined;
      readonly briefVersion?: number | undefined;
      readonly workspace?: string | undefined;
      readonly repairIdempotencyKey?: string | undefined;
    },
    options?: {
      readonly onEvent?: ((event: WorkerRuntimeEvent) => void) | undefined;
      readonly signal?: AbortSignal | undefined;
    },
  ): Promise<AcpRunnerDispatchOutcome>;
}

export interface AcpWorkerBackendOptions {
  readonly registry: AcpRunnerRegistryPort;
  /** Optional profile-card provider for deterministic selection/audit tests. */
  readonly profiles?: () => readonly AgentProfileCard[];
}

interface SelectedRunner {
  readonly deviceId: string;
  readonly deviceName: string;
  readonly profile: AgentProfileCard;
  readonly workspace?: string | undefined;
  readonly reason: 'pre_selected' | 'user_named' | 'auto';
}

function stripControlChars(input: string): string {
  let out = '';
  for (const ch of input) {
    const code = ch.charCodeAt(0);
    if (code === 9 || code === 10 || code === 13 || (code >= 32 && code !== 127)) out += ch;
    else out += ' ';
  }
  return out;
}

function cleanUserVisibleText(raw: string, max: number): string {
  return stripControlChars(projectModelText(raw)).replace(/\s+/g, ' ').trim().slice(0, max);
}

function permissionCheckpointKey(requestId: string): string {
  const key = `runner_permission:${requestId}`;
  if (key.length <= 80) return key;
  const digest = createHash('sha256').update(requestId).digest('hex').slice(0, 16);
  return `runner_permission:${requestId.slice(0, 36)}:${digest}`;
}

function buildPermissionCheckpoint(
  request: RunnerPermissionRequest,
  profile: AgentProfileCard,
): ReturnType<typeof HumanCheckpointRequestSchema.parse> {
  const titleBase = cleanUserVisibleText(request.title, 80) || '执行操作';
  const title = cleanUserVisibleText(`外部代理请求确认：${titleBase}`, 120);
  const toolLine = request.tool_name
    ? `${cleanUserVisibleText(request.tool_kind, 60)} · ${cleanUserVisibleText(request.tool_name, 120)}`
    : cleanUserVisibleText(request.tool_kind, 80);
  const preview = request.command_preview ? cleanUserVisibleText(request.command_preview, 500) : '';
  const promptParts = [
    `外部代理「${cleanUserVisibleText(profile.display_name, 80)}」请求你的确认后继续。`,
    request.red_line
      ? '该请求涉及支付、不可逆删除或对外发送等红线操作，必须由你明确批准；拒绝或超时会直接终止该请求。'
      : '只有你明确批准后，外部代理才会继续执行这一步。',
    `操作类型：${toolLine}`,
    ...(preview ? [`请求摘要：${preview}`] : []),
  ];
  const prompt = cleanUserVisibleText(promptParts.join('\n'), 1200);
  const evidenceText = cleanUserVisibleText(
    [
      `工具：${toolLine}`,
      ...(request.red_line
        ? [`红线标记：${request.red_line_reasons.join('、') || 'red_line'}`]
        : []),
      ...(preview ? [`请求摘要：${preview}`] : []),
    ].join('\n'),
    1900,
  );
  return HumanCheckpointRequestSchema.parse({
    checkpoint_key: permissionCheckpointKey(request.request_id),
    kind: 'custom',
    title,
    prompt,
    allow_comment: true,
    evidence: [{ kind: 'text', title: '外部代理请求详情', text: evidenceText }],
  });
}

function selectRunner(
  spec: WorkerTaskSpec,
  options: AcpWorkerBackendOptions,
  ctx: WorkerExecutionContext,
): SelectedRunner {
  const metadata = spec.metadata ?? {};
  const targetAgent =
    typeof metadata['target_agent'] === 'string' && metadata['target_agent'].trim()
      ? metadata['target_agent'].trim()
      : undefined;
  const runtimeBackend =
    typeof metadata['runtime_backend'] === 'string' ? metadata['runtime_backend'] : undefined;
  if (runtimeBackend && runtimeBackend !== 'acp') {
    throw new AiloraError(
      'ERR_RUNTIME_BACKEND_MISMATCH',
      `Task requested runtime_backend="${runtimeBackend}" but ran through the ACP backend`,
    );
  }
  const preDevice =
    typeof metadata['runner_device_id'] === 'string' ? metadata['runner_device_id'] : null;
  const preProfile =
    typeof metadata['runner_profile_id'] === 'string' ? metadata['runner_profile_id'] : null;
  if (preDevice && preProfile) {
    const choice = options.registry
      .listChoices()
      .find((c) => c.deviceId === preDevice && c.profile.id === preProfile);
    if (!choice) {
      throw new AiloraError(
        'ERR_AGENT_NOT_FOUND',
        'The selected runner agent is no longer paired or available',
      );
    }
    const workspace =
      typeof metadata['runner_workspace'] === 'string' && metadata['runner_workspace']
        ? metadata['runner_workspace']
        : (choice.profile.default_workspace ?? choice.allowedWorkspaces[0]);
    appendAuditLog(ctx.db, {
      actor: 'system:worker-runtime',
      plane: 'orchestrator',
      action: 'worker.runtime.selected',
      targetRef: spec.runId,
      metadata: {
        backend: 'acp',
        reason: targetAgent ? 'user_named' : 'pre_selected',
        target_agent: targetAgent ?? null,
        device_id: choice.deviceId,
        profile_id: choice.profile.id,
      },
    });
    return {
      deviceId: choice.deviceId,
      deviceName: choice.deviceName,
      profile: choice.profile,
      ...(workspace ? { workspace } : {}),
      reason: 'pre_selected',
    };
  }
  const choices = options.registry.listChoices().filter((choice) => choice.online);
  if (choices.length === 0) {
    throw new AiloraError('ERR_RUNNER_UNAVAILABLE', 'No online ailora-runner device is available');
  }
  const requiredCapabilities = Array.isArray(metadata['required_capabilities'])
    ? metadata['required_capabilities'].filter((v): v is string => typeof v === 'string')
    : [];
  const workspaceHint =
    typeof metadata['workspace_hint'] === 'string' ? metadata['workspace_hint'] : undefined;
  const filtered = choices.filter((choice) => {
    const card = choice.profile;
    if (
      requiredCapabilities.some(
        (cap) => !card.capabilities.includes(cap) && !card.tool_families.includes(cap),
      )
    ) {
      return false;
    }
    if (
      workspaceHint &&
      !choice.allowedWorkspaces.includes(workspaceHint) &&
      !card.allowed_workspaces.includes(workspaceHint)
    ) {
      return false;
    }
    return true;
  });
  let selected;
  if (targetAgent) {
    const lowered = targetAgent.toLowerCase();
    const matches = filtered.filter(
      (choice) =>
        choice.profile.id === targetAgent ||
        choice.profile.id.toLowerCase() === lowered ||
        choice.profile.display_name.toLowerCase() === lowered,
    );
    if (matches.length === 0) {
      throw new AiloraError(
        'ERR_AGENT_NOT_FOUND',
        `No online/eligible agent matches "${targetAgent}"`,
      );
    }
    const matchedDevices = new Set(matches.map((choice) => choice.deviceId));
    if (matchedDevices.size > 1) {
      throw new AiloraError(
        'ERR_AGENT_NOT_FOUND',
        `Agent "${targetAgent}" is ambiguous across multiple paired runner devices; select a specific device/profile first`,
      );
    }
    selected = [...matches].sort(
      (a, b) => a.deviceId.localeCompare(b.deviceId) || a.profile.id.localeCompare(b.profile.id),
    )[0]!;
  } else {
    if (filtered.length === 0) {
      throw new AiloraError(
        'ERR_AGENT_NOT_FOUND',
        'No online runner profile matches this task capability/workspace requirements',
      );
    }
    selected = [...filtered].sort(
      (a, b) => a.profile.id.localeCompare(b.profile.id) || a.deviceId.localeCompare(b.deviceId),
    )[0]!;
  }
  const workspace = selected.profile.default_workspace ?? selected.allowedWorkspaces[0];
  appendAuditLog(ctx.db, {
    actor: 'system:worker-runtime',
    plane: 'orchestrator',
    action: 'worker.runtime.selected',
    targetRef: spec.runId,
    metadata: {
      backend: 'acp',
      reason: targetAgent ? 'user_named' : 'auto',
      target_agent: targetAgent ?? null,
      device_id: selected.deviceId,
      profile_id: selected.profile.id,
      required_capabilities: requiredCapabilities,
    },
  });
  return {
    deviceId: selected.deviceId,
    deviceName: selected.deviceName,
    profile: selected.profile,
    ...(workspace ? { workspace } : {}),
    reason: targetAgent ? 'user_named' : 'auto',
  };
}

function materializeStagedArtifacts(
  spec: WorkerTaskSpec,
  ctx: WorkerExecutionContext,
  artifacts: Extract<AcpRunnerDispatchOutcome, { kind: 'completed' }>['artifacts'],
): WorkerDeliverable[] {
  const deliverables: WorkerDeliverable[] = [];
  if (artifacts.length === 0) return deliverables;
  prepareSandboxWorkspaceDir(ctx.dataDir, spec.workspaceSubdir);
  const workspaceRoot = resolveSafeDataPath(ctx.dataDir, spec.workspaceSubdir).absPath;
  for (const artifact of artifacts) {
    const rel = normalizeRunnerArtifactPath(artifact.path);
    if (!rel) {
      throw new AiloraError(
        'ERR_RUNNER_ARTIFACT_PATH',
        `Rejected unsafe runner artifact path "${artifact.path.slice(0, 80)}"`,
      );
    }
    const stagedBytes = readFileSync(artifact.absolutePath);
    const stagedSha = createHash('sha256').update(stagedBytes).digest('hex');
    if (stagedSha !== artifact.sha256 || stagedBytes.byteLength !== artifact.bytes) {
      throw new AiloraError(
        'ERR_RUNNER_ARTIFACT_MISMATCH',
        'Staged runner artifact changed after upload verification',
      );
    }
    const dest = resolveSafeDataPath(ctx.dataDir, `${spec.workspaceSubdir}/${rel}`);
    assertNoWorkspaceSymlinkPath(workspaceRoot, dest.absPath);
    mkdirSync(dirname(dest.absPath), { recursive: true });
    assertNoWorkspaceSymlinkPath(workspaceRoot, dest.absPath);
    writeFileSync(dest.absPath, stagedBytes);
    assertNoWorkspaceSymlinkPath(workspaceRoot, dest.absPath);
    deliverables.push({
      path: rel,
      title: artifact.title,
      artifactKind: artifact.artifactKind,
      mimeType: artifact.mimeType,
      bytes: stagedBytes.byteLength,
    });
  }
  return deliverables;
}

/**
 * ADR-0071 `AcpWorkerBackend`: dispatches coding-agent tasks to locally logged-in CLIs
 * through the outbound-only `ailora-runner` channel. Executions are isolated per Run;
 * permission callbacks bridge to durable human checkpoints; artifacts are staged and
 * verified before entering the shared acceptance pipeline.
 */
export class AcpWorkerBackend implements WorkerRuntimeBackend {
  readonly kind = 'acp' as const;
  readonly runtimeKind = 'acp' as const;
  readonly label = 'ACP Agent (Outbound Runner)';

  constructor(private readonly options: AcpWorkerBackendOptions) {}

  isAvailable(): boolean {
    return this.options.registry.listChoices().some((choice) => choice.online);
  }

  describeCapabilities(): AgentProfileCard[] {
    return this.options.profiles
      ? [...this.options.profiles()]
      : this.options.registry.listProfiles();
  }

  async execute(spec: WorkerTaskSpec, ctx: WorkerExecutionContext): Promise<WorkerRunResult> {
    if (spec.agentRole && spec.agentRole !== 'worker') {
      return {
        status: 'failed',
        summary: '仅工作角色可以使用外部 ACP 执行器。',
        artifacts: [],
        acceptancePassed: false,
        errorCode: 'ERR_AUTH_FORBIDDEN',
        errorMessage: 'External executors are restricted to the worker role',
      };
    }
    let selected: SelectedRunner;
    try {
      selected = selectRunner(spec, this.options, ctx);
    } catch (err) {
      return this.failureFromError(err);
    }
    if (!selected.profile.online) {
      return {
        status: 'failed',
        summary: `外部代理「${selected.profile.display_name}」当前离线，未执行任务。`,
        artifacts: [],
        acceptancePassed: false,
        errorCode: 'ERR_RUNNER_UNAVAILABLE',
        errorMessage: 'Selected runner profile is offline',
      };
    }
    const metadata = spec.metadata ?? {};
    const dispatchId = this.options.registry.makeDispatchId({
      runId: spec.runId,
      briefVersion: spec.briefVersion,
      repairIdempotencyKey:
        typeof metadata['repair_idempotency_key'] === 'string'
          ? metadata['repair_idempotency_key']
          : undefined,
    });
    const pendingPermission = this.options.registry.pendingPermissionFor(dispatchId);
    const resumed = ctx.resumedCheckpoints ?? [];

    try {
      let outcome: AcpRunnerDispatchOutcome;
      if (pendingPermission) {
        const expectedKey = permissionCheckpointKey(pendingPermission.request_id);
        const matching = resumed.find((cp) => cp.checkpoint_key === expectedKey);
        if (!matching) {
          // The user has not decided yet (duplicate scheduling); re-surface the durable
          // checkpoint without dispatching a second runner task.
          return this.permissionInterruption(pendingPermission, selected.profile);
        }
        ctx.markCheckpointInjected?.([matching.id]);
        outcome = await this.options.registry.resumePermission(
          dispatchId,
          matching.status === 'approved' ? 'approved' : 'changes_requested',
          matching.decision_comment ?? undefined,
          { signal: ctx.abortSignal },
        );
      } else if (resumed.some((cp) => cp.checkpoint_key?.startsWith('runner_permission:'))) {
        // A permission checkpoint exists, but the live dispatch is gone (server restart or
        // disconnect grace elapsed). Fail closed instead of silently submitting twice.
        return {
          status: 'failed',
          summary: '外部代理的确认请求已失效，请重新交办任务。',
          artifacts: [],
          acceptancePassed: false,
          errorCode: 'ERR_RUNNER_DISPATCH_MISSING',
          errorMessage: 'Runner dispatch missing after permission checkpoint resume',
        };
      } else {
        outcome = await this.options.registry.dispatch(
          selected.deviceId,
          {
            runId: spec.runId,
            dispatchId,
            profileId: selected.profile.id,
            title: spec.title,
            intent: spec.intent,
            acceptanceCriteria: spec.acceptanceCriteria,
            timeoutMs: spec.timeoutMs,
            maxCostUsd: spec.maxCostUsd,
            briefVersion: spec.briefVersion,
            ...(selected.workspace ? { workspace: selected.workspace } : {}),
            repairIdempotencyKey:
              typeof metadata['repair_idempotency_key'] === 'string'
                ? metadata['repair_idempotency_key']
                : undefined,
          },
          {
            signal: ctx.abortSignal,
            onEvent: (event) => {
              ctx.onRuntimeEvent?.(event);
              if (event.kind === 'progress') {
                ctx.onProgress?.(
                  event.state === 'checking' ? 'checking' : 'working',
                  'runner_progress',
                );
                ctx.onStepProgress?.({
                  name: cleanUserVisibleText(event.message, 120) || '外部代理进度',
                  capability: 'external.acp',
                  ok: true,
                });
              } else if (event.kind === 'update') {
                ctx.onStepProgress?.({
                  name: cleanUserVisibleText(event.message, 120) || '外部代理更新',
                  capability: 'external.acp',
                  ok: true,
                  detailMd: wrapUntrustedExternalContent(
                    `runner://${selected.profile.id}/${dispatchId}`,
                    event.message,
                    { maxContentChars: 2000 },
                  ),
                });
              }
            },
          },
        );
      }
      while (outcome.kind === 'permission_request') {
        return this.permissionInterruption(outcome.request, selected.profile);
      }
      if (outcome.kind === 'completed') {
        if (ctx.abortSignal.aborted) {
          return {
            status: 'cancelled',
            summary: '任务已取消。',
            artifacts: [],
            acceptancePassed: false,
          };
        }
        const artifacts = materializeStagedArtifacts(spec, ctx, outcome.artifacts);
        const wrapped = outcome.summary.trim()
          ? wrapUntrustedExternalContent(
              `runner://${selected.profile.id}/${dispatchId}`,
              outcome.summary,
              { maxContentChars: 4000 },
            )
          : '';
        return {
          status: 'completed',
          summary:
            cleanUserVisibleText(
              `外部代理「${selected.profile.display_name}」已完成任务「${spec.title}」。`,
              800,
            ) + (wrapped ? `\n\n${wrapped}` : ''),
          artifacts,
          acceptancePassed: true,
        };
      }
      if (outcome.kind === 'cancelled') {
        return {
          status: 'cancelled',
          summary: '外部代理任务已取消。',
          artifacts: [],
          acceptancePassed: false,
          ...(outcome.reason ? { errorMessage: outcome.reason.slice(0, 500) } : {}),
        };
      }
      return {
        status: ctx.abortSignal.aborted ? 'cancelled' : 'failed',
        summary: `外部代理未完成任务（${outcome.code}）。`,
        artifacts: [],
        acceptancePassed: false,
        errorCode: outcome.code,
        errorMessage: outcome.message.slice(0, 500),
      };
    } catch (err) {
      return this.failureFromError(err);
    }
  }

  private permissionInterruption(
    request: RunnerPermissionRequest,
    profile: AgentProfileCard,
  ): WorkerRunResult {
    const checkpointRequest = buildPermissionCheckpoint(request, profile);
    return {
      status: 'interrupted',
      summary: `外部代理需要你的确认：${checkpointRequest.title}`,
      artifacts: [],
      acceptancePassed: false,
      interruption: { awaiting: 'checkpoint', checkpoint_request: checkpointRequest },
    };
  }

  private failureFromError(err: unknown): WorkerRunResult {
    if (err instanceof AiloraError && err.code === 'ERR_CANCELLED') {
      return {
        status: 'cancelled',
        summary: '任务已取消。',
        artifacts: [],
        acceptancePassed: false,
      };
    }
    const code = err instanceof AiloraError ? err.code : 'ERR_WORKER_EXTERNAL';
    const message = err instanceof Error ? err.message : 'External ACP runtime failed';
    return {
      status: 'failed',
      summary: `外部代理未完成任务（${code}）。`,
      artifacts: [],
      acceptancePassed: false,
      errorCode: code,
      errorMessage: message.slice(0, 500),
    };
  }
}

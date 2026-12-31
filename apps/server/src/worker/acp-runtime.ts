import { createHash } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import {
  AiloraError,
  HumanCheckpointRequestSchema,
  isCanonicalRunnerWorkspacePath,
  normalizeRunnerArtifactPath,
  wrapUntrustedExternalContent,
  type AgentProfileCard,
  type RunnerPermissionContext,
  type RunnerPermissionRequest,
  type WorkerRuntimeEvent,
} from '@ailora/protocol';
import {
  PermissionEngine,
  isCleanWorkspaceRelativePath,
  isRunnerWorkspaceWithinAllowedRoot,
  normalizeRunnerWorkspacePath,
  recordPermissionDeniedAudit,
  type PermissionDetail,
} from '../approval/index.js';
import { prepareSandboxWorkspaceDir, resolveSafeDataPath } from '../config/workspace-fs.js';
import { projectModelText } from '../llm/projection.js';
import { insertAgentMessage } from '../db/agent-messages-store.js';
import { enqueueInboxItem } from '../db/thread-inbox-store.js';
import { appendAuditLog, getRunnerDeviceById } from '../db/index.js';
import { assertNoWorkspaceSymlinkPath } from './workspace-safety.js';
import type {
  WorkerApprovalRequest,
  WorkerDeliverable,
  WorkerExecutionContext,
  WorkerRunResult,
  WorkerTaskSpec,
} from './adapter.js';
import type { WorkerRuntimeBackend } from './runtime.js';

/**
 * ADR-0084 defensive check: a runner permission frame is protected when any red-line signal
 * (red_line flag, high risk tier, non-empty reasons) or protected typed metadata is present,
 * even if a malformed/foreign frame claims red_line=false or a project capability.
 */
export function runnerPermissionRequiresCheckpoint(
  request: Pick<RunnerPermissionRequest, 'red_line' | 'risk_tier' | 'red_line_reasons'> & {
    readonly context?: RunnerPermissionContext | undefined;
  },
): boolean {
  if (request.red_line || request.risk_tier === 'high' || request.red_line_reasons.length > 0) {
    return true;
  }
  const context = request.context;
  return Boolean(
    context &&
    (context.payment ||
      context.external_send ||
      context.credential ||
      context.remote ||
      context.network),
  );
}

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

export interface AcpPendingPermissionOwner {
  readonly deviceId: string;
  readonly profileId: string;
  readonly workspace?: string | undefined;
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
  pendingPermissionOwner(dispatchId: string): AcpPendingPermissionOwner | null;
  cancelDispatch(
    dispatchId: string,
    options?: { readonly reason?: string | undefined; readonly kill?: boolean | undefined },
  ): boolean;
  resumePermission(
    dispatchId: string,
    decision: 'approved' | 'rejected' | 'changes_requested',
    comment?: string,
    options?: {
      readonly signal?: AbortSignal | undefined;
      readonly decisionSource?: 'user' | 'grant' | undefined;
    },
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
  readonly reason: 'pre_selected' | 'user_named' | 'auto' | 'dispatch_owner';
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

const RUNNER_APPROVAL_USE_CASES = new Set([
  'runner_file_read',
  'runner_file_write',
  'runner_command',
]);

function parseStoredRunnerApprovalDetail(
  raw: string | null | undefined,
): Record<string, unknown> | null {
  if (!raw) return null;
  try {
    const parsed = JSON.parse(raw) as unknown;
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return null;
    const action = (parsed as Record<string, unknown>)['action_context'];
    if (!action || typeof action !== 'object' || Array.isArray(action)) return null;
    return action as Record<string, unknown>;
  } catch {
    return null;
  }
}

/**
 * ADR-0084 durable approval resume guard: a structured runner approval interruption persists
 * its dispatch owner and dispatch id in approval action_context. If the live dispatch is gone,
 * resumption must fail closed instead of submitting the task again to a fresh runner.
 */
function hasDurableRunnerApprovalForDispatch(
  db: DatabaseSync,
  runId: string,
  dispatchId: string,
): boolean {
  const rows = db
    .prepare(
      `SELECT context_json FROM approvals
       WHERE run_id = ?
         AND use_case IN ('runner_file_read', 'runner_file_write', 'runner_command')`,
    )
    .all(runId) as Array<{ context_json: string | null }>;
  return rows.some((row) => {
    const action = parseStoredRunnerApprovalDetail(row.context_json);
    return action?.['runner_dispatch_id'] === dispatchId;
  });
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

const RUNNER_PROJECT_USE_CASE: Readonly<Record<'file_read' | 'file_write' | 'command', string>> = {
  file_read: 'runner_file_read',
  file_write: 'runner_file_write',
  command: 'runner_command',
};

const RUNNER_PROJECT_ACTION_LABEL: Readonly<
  Record<'file_read' | 'file_write' | 'command', string>
> = {
  file_read: '读取文件',
  file_write: '写入文件',
  command: '运行命令',
};

type RunnerProjectCapability = 'file_read' | 'file_write' | 'command';

function isRunnerProjectCapability(capability: string): capability is RunnerProjectCapability {
  return capability === 'file_read' || capability === 'file_write' || capability === 'command';
}

function runnerWorkspaceDisplayName(workspacePath: string): string {
  const leaf =
    workspacePath
      .replace(/[\\/]+$/, '')
      .split(/[\\/]/)
      .filter(Boolean)
      .at(-1)
      ?.trim() || '项目工作区';
  return leaf.slice(0, 120);
}

function runnerApprovalDestination(deviceId: string, workspacePath: string): string {
  const hash = createHash('sha256')
    .update(normalizeRunnerWorkspacePath(workspacePath))
    .digest('hex')
    .slice(0, 24);
  return `runner:${deviceId}:${hash}`.slice(0, 256);
}

function runnerImpactSummary(input: {
  readonly deviceName: string;
  readonly workspacePath: string;
  readonly capability: RunnerProjectCapability;
  readonly paths: readonly string[];
}): string {
  const workspaceName = cleanUserVisibleText(runnerWorkspaceDisplayName(input.workspacePath), 80);
  const deviceName = cleanUserVisibleText(input.deviceName || '已配对设备', 80);
  const pathPart =
    input.paths.length > 0
      ? ` · ${input.paths
          .slice(0, 3)
          .map((path) => cleanUserVisibleText(path, 120))
          .join('、')}${input.paths.length > 3 ? ` 等 ${input.paths.length} 个` : ''}`
      : '';
  return cleanUserVisibleText(
    `项目：${workspaceName}（设备 ${deviceName}） · ${RUNNER_PROJECT_ACTION_LABEL[input.capability]}${pathPart}`,
    500,
  );
}

const RUNNER_DENIAL_COPY: Readonly<
  Record<
    string,
    { readonly message: string; readonly agentFeedback: string; readonly userSummary: string }
  >
> = {
  runner_workspace_forbidden: {
    message:
      'Runner workspace is outside the paired device allowlist or selected dispatch workspace',
    agentFeedback:
      'The runner workspace does not match the paired device allowlist or the selected dispatch workspace. Do not switch workspaces; report back to the user instead.',
    userSummary: '外部代理请求的工作区与已配对设备允许的范围不一致，已经拦下。',
  },
  workspace_path_outside: {
    message: 'The requested path is outside the runner workspace',
    agentFeedback:
      'The requested path is outside the runner workspace. Stay inside the workspace or report back to the user instead of retrying outside it.',
    userSummary: '这个操作访问了项目工作区之外的路径，已经拦下。',
  },
  runner_permission_invalid: {
    message: 'Runner permission request paths are not valid workspace-relative targets',
    agentFeedback:
      'The permission request target paths are malformed or not workspace-relative. Stay inside the workspace and report back to the user instead of retrying.',
    userSummary: '外部代理的权限请求路径不合法，已经拦下。',
  },
};

type RunnerPermissionEvaluation =
  | { readonly kind: 'allow'; readonly decisionSource: 'user' | 'grant' }
  | {
      readonly kind: 'deny';
      readonly reasonCode: string;
      readonly message: string;
      readonly agentFeedback: string;
      readonly userSummary: string;
    }
  | { readonly kind: 'approval'; readonly approvalRequest: WorkerApprovalRequest }
  | { readonly kind: 'checkpoint' };

function requireAllowedWorkspaceRoot(
  allowedWorkspaces: readonly string[],
  requested: string | undefined,
): string {
  if (
    typeof requested !== 'string' ||
    !requested ||
    !isCanonicalRunnerWorkspacePath(requested) ||
    !allowedWorkspaces.some((root) => isRunnerWorkspaceWithinAllowedRoot(root, requested))
  ) {
    throw new AiloraError(
      'ERR_RUNNER_WORKSPACE_UNSAFE',
      'Runner workspace must equal a canonical allowed_workspaces root',
    );
  }
  return requested;
}

function selectRunner(
  spec: WorkerTaskSpec,
  options: AcpWorkerBackendOptions,
  ctx: WorkerExecutionContext,
  owner?: AcpPendingPermissionOwner | undefined,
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
  const workspaceHint =
    typeof metadata['workspace_hint'] === 'string' && metadata['workspace_hint']
      ? metadata['workspace_hint']
      : undefined;
  if (workspaceHint && !isCanonicalRunnerWorkspacePath(workspaceHint)) {
    throw new AiloraError(
      'ERR_RUNNER_WORKSPACE_UNSAFE',
      'Runner workspace hint must equal a canonical allowed_workspaces root',
    );
  }
  const preDevice =
    typeof metadata['runner_device_id'] === 'string' ? metadata['runner_device_id'] : null;
  const preProfile =
    typeof metadata['runner_profile_id'] === 'string' ? metadata['runner_profile_id'] : null;
  if (owner) {
    const pinnedDevice = preDevice?.trim();
    const pinnedProfile = preProfile?.trim();
    if (pinnedDevice && pinnedDevice !== owner.deviceId) {
      throw new AiloraError(
        'ERR_CONFLICT',
        'Pending runner permission belongs to a different runner device',
      );
    }
    if (pinnedProfile && pinnedProfile !== owner.profileId) {
      throw new AiloraError(
        'ERR_CONFLICT',
        'Pending runner permission belongs to a different runner profile',
      );
    }
    const choice = options.registry
      .listChoices()
      .find((c) => c.deviceId === owner.deviceId && c.profile.id === owner.profileId);
    if (!choice) {
      throw new AiloraError(
        'ERR_RUNNER_PROFILE_UNAVAILABLE',
        'The dispatch owner runner profile is no longer paired or available',
      );
    }
    if (targetAgent) {
      const lowered = targetAgent.toLowerCase();
      const matchesOwner =
        choice.profile.id === targetAgent ||
        choice.profile.id.toLowerCase() === lowered ||
        choice.profile.display_name.toLowerCase() === lowered;
      if (!matchesOwner) {
        throw new AiloraError(
          'ERR_CONFLICT',
          'Pending runner permission owner does not match target_agent',
        );
      }
    }
    if (!owner.workspace) {
      throw new AiloraError(
        'ERR_RUNNER_WORKSPACE_UNSAFE',
        'Pending runner dispatch has no canonical workspace',
      );
    }
    const workspace = requireAllowedWorkspaceRoot(choice.allowedWorkspaces, owner.workspace);
    if (typeof metadata['runner_workspace'] === 'string' && metadata['runner_workspace']) {
      const requestedWorkspace = requireAllowedWorkspaceRoot(
        choice.allowedWorkspaces,
        metadata['runner_workspace'],
      );
      if (
        normalizeRunnerWorkspacePath(requestedWorkspace) !== normalizeRunnerWorkspacePath(workspace)
      ) {
        throw new AiloraError(
          'ERR_CONFLICT',
          'Pending runner permission workspace does not match task metadata',
        );
      }
    }
    if (workspaceHint) {
      const hintedWorkspace = requireAllowedWorkspaceRoot(choice.allowedWorkspaces, workspaceHint);
      if (
        normalizeRunnerWorkspacePath(hintedWorkspace) !== normalizeRunnerWorkspacePath(workspace)
      ) {
        throw new AiloraError(
          'ERR_CONFLICT',
          'Pending runner permission workspace does not match workspace_hint metadata',
        );
      }
    }
    appendAuditLog(ctx.db, {
      actor: 'system:worker-runtime',
      plane: 'orchestrator',
      action: 'worker.runtime.selected',
      targetRef: spec.runId,
      metadata: {
        backend: 'acp',
        reason: 'dispatch_owner',
        target_agent: targetAgent ?? null,
        device_id: choice.deviceId,
        profile_id: choice.profile.id,
        workspace_path: workspace,
      },
    });
    return {
      deviceId: choice.deviceId,
      deviceName: choice.deviceName,
      profile: choice.profile,
      workspace,
      reason: 'dispatch_owner',
    };
  }
  if (preDevice) {
    const deviceChoices = options.registry.listChoices().filter((c) => c.deviceId === preDevice);
    let choice: AcpRunnerChoice | undefined;
    if (preProfile) {
      choice = deviceChoices.find((c) => c.profile.id === preProfile);
    } else if (targetAgent) {
      const lowered = targetAgent.toLowerCase();
      const matches = deviceChoices.filter(
        (c) =>
          c.profile.id === targetAgent ||
          c.profile.id.toLowerCase() === lowered ||
          c.profile.display_name.toLowerCase() === lowered,
      );
      if (matches.length > 1) {
        throw new AiloraError(
          'ERR_AGENT_NOT_FOUND',
          `Agent "${targetAgent}" matches multiple profiles on runner device "${preDevice}"`,
        );
      }
      choice = matches[0];
    } else {
      choice = [...deviceChoices].sort((a, b) => a.profile.id.localeCompare(b.profile.id))[0];
    }
    if (!choice) {
      throw new AiloraError(
        'ERR_AGENT_NOT_FOUND',
        'The selected runner agent is no longer paired or available',
      );
    }
    if (!choice.online) {
      throw new AiloraError(
        'ERR_RUNNER_UNAVAILABLE',
        `Selected runner device "${choice.deviceName}" is currently offline`,
      );
    }
    let requestedWorkspace: string | undefined;
    for (const key of ['runner_workspace', 'workspace_hint'] as const) {
      const raw = metadata[key];
      if (typeof raw !== 'string' || !raw) continue;
      const candidate = requireAllowedWorkspaceRoot(choice.allowedWorkspaces, raw);
      if (
        requestedWorkspace &&
        normalizeRunnerWorkspacePath(requestedWorkspace) !== normalizeRunnerWorkspacePath(candidate)
      ) {
        throw new AiloraError(
          'ERR_CONFLICT',
          'Runner workspace metadata fields disagree on the selected workspace',
        );
      }
      requestedWorkspace = candidate;
    }
    const workspace = requireAllowedWorkspaceRoot(
      choice.allowedWorkspaces,
      requestedWorkspace ?? choice.profile.default_workspace ?? choice.allowedWorkspaces[0],
    );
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
      workspace,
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
  if (
    workspaceHint &&
    !choices.some((choice) =>
      choice.allowedWorkspaces.some((root) =>
        isRunnerWorkspaceWithinAllowedRoot(root, workspaceHint),
      ),
    )
  ) {
    throw new AiloraError(
      'ERR_RUNNER_WORKSPACE_UNSAFE',
      'Runner workspace hint must equal a canonical allowed_workspaces root',
    );
  }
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
      !choice.allowedWorkspaces.some((root) =>
        isRunnerWorkspaceWithinAllowedRoot(root, workspaceHint),
      )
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
  const workspace = requireAllowedWorkspaceRoot(
    selected.allowedWorkspaces,
    workspaceHint ?? selected.profile.default_workspace ?? selected.allowedWorkspaces[0],
  );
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
    workspace,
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
    if (
      ctx.originChannel === 'inbound_email' ||
      spec.metadata?.['origin_channel'] === 'inbound_email'
    ) {
      return {
        status: 'failed',
        summary: '来自外部邮件的任务不能直接派发到外部 ACP 执行器，请在应用内确认后发起。',
        artifacts: [],
        acceptancePassed: false,
        errorCode: 'ERR_POLICY_DENIED',
        errorMessage:
          'External ACP executors cannot run inbound-email-originated tasks without direct in-app delegation',
      };
    }
    const metadata = spec.metadata ?? {};
    const repairIdempotencyKey =
      typeof metadata['repair_idempotency_key'] === 'string'
        ? metadata['repair_idempotency_key']
        : undefined;
    const hasRepairIdempotencyKey = Boolean(repairIdempotencyKey?.trim());
    const dispatchId = this.options.registry.makeDispatchId({
      runId: spec.runId,
      briefVersion: spec.briefVersion,
      repairIdempotencyKey,
    });
    const pendingPermission = this.options.registry.pendingPermissionFor(dispatchId);
    if (pendingPermission && ctx.abortSignal.aborted) {
      this.options.registry.cancelDispatch(dispatchId, { reason: 'run_cancelled', kill: true });
      return {
        status: 'cancelled',
        summary: '任务已取消。',
        artifacts: [],
        acceptancePassed: false,
      };
    }
    if (!pendingPermission) {
      const durableRunnerApproval = hasDurableRunnerApprovalForDispatch(
        ctx.db,
        spec.runId,
        dispatchId,
      );
      const legacyRunnerApprovalResume =
        !hasRepairIdempotencyKey &&
        (ctx.resumedApprovals ?? []).some((entry) => RUNNER_APPROVAL_USE_CASES.has(entry.use_case));
      if (durableRunnerApproval || legacyRunnerApprovalResume) {
        return {
          status: 'failed',
          summary: '外部代理的确认请求已失效，请重新交办任务。',
          artifacts: [],
          acceptancePassed: false,
          errorCode: 'ERR_RUNNER_DISPATCH_MISSING',
          errorMessage: 'Runner dispatch missing after structured runner approval resume',
        };
      }
    }
    let selected: SelectedRunner;
    try {
      if (pendingPermission) {
        const owner = this.options.registry.pendingPermissionOwner(dispatchId);
        if (!owner) {
          return {
            status: 'failed',
            summary: '外部代理的确认请求已失效，请重新交办任务。',
            artifacts: [],
            acceptancePassed: false,
            errorCode: 'ERR_RUNNER_DISPATCH_MISSING',
            errorMessage: 'Pending runner permission dispatch owner is missing',
          };
        }
        selected = selectRunner(spec, this.options, ctx, owner);
      } else {
        selected = selectRunner(spec, this.options, ctx);
      }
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
    const resumed = ctx.resumedCheckpoints ?? [];

    const auditManualDenial = (
      request: RunnerPermissionRequest,
      reasonCode: string,
      metadata: Readonly<Record<string, unknown>> = {},
    ): Extract<RunnerPermissionEvaluation, { kind: 'deny' }> => {
      const copy = RUNNER_DENIAL_COPY[reasonCode] ?? RUNNER_DENIAL_COPY.runner_permission_invalid!;
      const context = request.context;
      recordPermissionDeniedAudit(ctx.db, {
        actor: 'system:runner-permission',
        runId: spec.runId,
        connector: 'sandbox',
        useCase: `runner_${context?.capability ?? 'unknown'}`,
        destination: runnerApprovalDestination(
          selected.deviceId,
          context?.workspace_path ?? selected.workspace ?? '',
        ),
        reasonCode,
        policy: 'capability_boundary',
        ...(ctx.routineId ? { routineId: ctx.routineId } : {}),
        taskId: spec.runId,
        metadata: {
          backend: 'acp',
          dispatch_id: dispatchId,
          permission_request_id: request.request_id,
          device_id: selected.deviceId,
          profile_id: selected.profile.id,
          ...(context?.workspace_path ? { workspace_path: context.workspace_path } : {}),
          ...(context?.capability ? { capability: context.capability } : {}),
          ...metadata,
        },
      });
      return { kind: 'deny', reasonCode, ...copy };
    };

    const evaluateRunnerPermission = (
      request: RunnerPermissionRequest,
    ): RunnerPermissionEvaluation => {
      const context: RunnerPermissionContext | undefined = request.context;
      if (!context) return { kind: 'checkpoint' };
      const workspacePath = context.workspace_path.trim();
      if (!isCanonicalRunnerWorkspacePath(workspacePath)) {
        return auditManualDenial(request, 'runner_workspace_forbidden');
      }
      const device = getRunnerDeviceById(ctx.db, selected.deviceId);
      if (
        !device ||
        device.revoked_at ||
        !device.allowed_workspaces.some((root) =>
          isRunnerWorkspaceWithinAllowedRoot(root, workspacePath),
        )
      ) {
        return auditManualDenial(request, 'runner_workspace_forbidden');
      }
      if (
        !selected.workspace ||
        !isCanonicalRunnerWorkspacePath(selected.workspace) ||
        normalizeRunnerWorkspacePath(selected.workspace) !==
          normalizeRunnerWorkspacePath(workspacePath)
      ) {
        return auditManualDenial(request, 'runner_workspace_forbidden');
      }
      if (context.outside_workspace) {
        return auditManualDenial(request, 'workspace_path_outside', {
          paths: context.paths.slice(0, 8).map((path) => path.slice(0, 120)),
        });
      }
      const paths = [...context.paths];
      if (paths.some((path) => !isCleanWorkspaceRelativePath(path))) {
        return auditManualDenial(request, 'runner_permission_invalid', {
          paths: paths.slice(0, 8).map((path) => path.slice(0, 120)),
        });
      }
      if (runnerPermissionRequiresCheckpoint(request)) return { kind: 'checkpoint' };
      if (!isRunnerProjectCapability(context.capability)) return { kind: 'checkpoint' };
      if (
        (context.capability === 'file_read' || context.capability === 'file_write') &&
        paths.length === 0
      ) {
        return { kind: 'checkpoint' };
      }
      if (ctx.permissionMode === 'ask') return { kind: 'checkpoint' };
      const capability = context.capability;
      const useCase = RUNNER_PROJECT_USE_CASE[capability];
      const destination = runnerApprovalDestination(selected.deviceId, workspacePath);
      const detail: PermissionDetail = {
        runner_device_id: selected.deviceId,
        runner_permission_request_id: request.request_id,
        workspace_path: workspacePath,
        ...(paths.length > 0 ? { required_paths: paths, relative_path: paths[0] } : {}),
      };
      const impactSummary = runnerImpactSummary({
        deviceName: selected.deviceName,
        workspacePath,
        capability,
        paths,
      });
      const riskTier: 'low' | 'medium' = capability === 'file_read' ? 'low' : 'medium';
      const engine = new PermissionEngine({
        approvalGate: ctx.approvalGate,
        ...(ctx.preapprovalStore ? { preapprovalStore: ctx.preapprovalStore } : {}),
      });
      const decision = engine.evaluate({
        connector: 'sandbox',
        destination,
        use_case: useCase,
        risk_tier: riskTier,
        run_id: spec.runId,
        ...(ctx.routineId ? { routine_id: ctx.routineId } : {}),
        ...(ctx.permissionMode ? { permission_mode: ctx.permissionMode } : {}),
        impact_summary: impactSummary,
        detail,
        actor: 'system:runner-permission',
        audit_metadata: {
          backend: 'acp',
          dispatch_id: dispatchId,
          permission_request_id: request.request_id,
          device_id: selected.deviceId,
          profile_id: selected.profile.id,
          capability,
          use_case: useCase,
          destination,
          paths,
        },
      });
      if (decision.outcome === 'allow' && decision.source) {
        const mode = decision.source.mode;
        if (mode === 'autonomy_grant' || mode === 'approval') {
          if (mode === 'autonomy_grant') {
            appendAuditLog(ctx.db, {
              actor: 'system:runner-permission',
              plane: 'approval',
              action: 'runner.permission.auto_approved',
              targetRef: spec.runId,
              metadata: {
                run_id: spec.runId,
                backend: 'acp',
                dispatch_id: dispatchId,
                permission_request_id: request.request_id,
                device_id: selected.deviceId,
                profile_id: selected.profile.id,
                workspace_path: workspacePath,
                capability,
                use_case: useCase,
                destination,
                paths,
                ...(decision.grant_id ? { grant_id: decision.grant_id } : {}),
              },
            });
          }
          return {
            kind: 'allow',
            decisionSource: mode === 'autonomy_grant' ? 'grant' : 'user',
          };
        }
        return { kind: 'checkpoint' };
      }
      if (decision.outcome === 'deny') {
        // PermissionEngine already wrote the single deterministic `permission.denied`/`email.denied`
        // audit row (with backend/dispatch metadata passed above); never duplicate it here.
        return {
          kind: 'deny',
          reasonCode: decision.reason_code,
          message: decision.error?.message ?? 'Runner permission denied',
          agentFeedback:
            decision.agent_feedback ??
            'This action is outside the current permission scope. Report back to the user instead of retrying.',
          userSummary: decision.user_summary ?? '这个操作超出了当前权限范围，已经拦下。',
        };
      }
      const existing = ctx.db
        .prepare(
          `SELECT id FROM approvals
           WHERE run_id = ? AND connector = 'sandbox' AND destination = ? AND use_case = ?
             AND status = 'pending'
           ORDER BY created_at DESC LIMIT 1`,
        )
        .get(spec.runId, destination, useCase) as { id?: string } | undefined;
      const approvalRequest: WorkerApprovalRequest = {
        connector: 'sandbox',
        destination,
        use_case: useCase,
        impact_summary: impactSummary,
        risk_tier: riskTier,
        allowed_scopes: ['once'],
        detail: {
          runner_device_id: selected.deviceId,
          runner_profile_id: selected.profile.id,
          runner_dispatch_id: dispatchId,
          runner_permission_request_id: request.request_id,
          workspace_path: workspacePath,
          ...(paths.length > 0 ? { relative_path: paths[0], required_paths: paths } : {}),
        },
        ...(existing?.id ? { precreated_approval_id: existing.id } : {}),
      };
      return { kind: 'approval', approvalRequest };
    };

    try {
      let outcome: AcpRunnerDispatchOutcome;
      let lastDenial: Extract<RunnerPermissionEvaluation, { kind: 'deny' }> | null = null;
      if (pendingPermission) {
        const expectedKey = permissionCheckpointKey(pendingPermission.request_id);
        const matching = resumed.find((cp) => cp.checkpoint_key === expectedKey);
        if (matching) {
          ctx.markCheckpointInjected?.([matching.id]);
          outcome = await this.options.registry.resumePermission(
            dispatchId,
            matching.status === 'approved' ? 'approved' : 'changes_requested',
            matching.decision_comment ?? undefined,
            { signal: ctx.abortSignal, decisionSource: 'user' },
          );
        } else {
          const evaluation = evaluateRunnerPermission(pendingPermission);
          if (evaluation.kind === 'allow') {
            outcome = await this.options.registry.resumePermission(
              dispatchId,
              'approved',
              undefined,
              { signal: ctx.abortSignal, decisionSource: evaluation.decisionSource },
            );
          } else if (evaluation.kind === 'deny') {
            lastDenial = evaluation;
            outcome = await this.options.registry.resumePermission(
              dispatchId,
              'rejected',
              evaluation.agentFeedback,
              { signal: ctx.abortSignal },
            );
          } else if (evaluation.kind === 'approval') {
            return this.approvalInterruption(evaluation.approvalRequest);
          } else {
            // Legacy/unstructured or protected requests keep the durable human checkpoint;
            // a duplicate schedule re-surfaces it without dispatching a second runner task.
            return this.permissionInterruption(pendingPermission, selected.profile);
          }
        }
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
        if (ctx.abortSignal.aborted) {
          this.options.registry.cancelDispatch(dispatchId, { reason: 'run_cancelled', kill: true });
          return {
            status: 'cancelled',
            summary: '任务已取消。',
            artifacts: [],
            acceptancePassed: false,
          };
        }
        const evaluation = evaluateRunnerPermission(outcome.request);
        if (evaluation.kind === 'checkpoint') {
          return this.permissionInterruption(outcome.request, selected.profile);
        }
        if (evaluation.kind === 'approval') {
          return this.approvalInterruption(evaluation.approvalRequest);
        }
        if (evaluation.kind === 'deny') {
          lastDenial = evaluation;
          outcome = await this.options.registry.resumePermission(
            dispatchId,
            'rejected',
            evaluation.agentFeedback,
            { signal: ctx.abortSignal },
          );
          continue;
        }
        outcome = await this.options.registry.resumePermission(dispatchId, 'approved', undefined, {
          signal: ctx.abortSignal,
          decisionSource: evaluation.decisionSource,
        });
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
      if (lastDenial && !ctx.abortSignal.aborted) {
        return {
          status: 'failed',
          summary: '外部代理未完成任务（ERR_POLICY_DENIED）。',
          artifacts: [],
          acceptancePassed: false,
          errorCode: 'ERR_POLICY_DENIED',
          errorMessage: cleanUserVisibleText(lastDenial.agentFeedback, 500),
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

  private approvalInterruption(approvalRequest: WorkerApprovalRequest): WorkerRunResult {
    return {
      status: 'interrupted',
      summary: `外部代理需要你的确认：${approvalRequest.impact_summary}`,
      artifacts: [],
      acceptancePassed: false,
      interruption: { awaiting: 'approval', approval_request: approvalRequest },
    };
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

/**
 * ADR-0123: Routes an external ACP subagent result directly through STRICT `agent_messages`
 * and `thread_inbox` (`subagent_message`) so the real Main Agent wakes with full context
 * without any legacy acceptance pipeline.
 */
export function routeAcpResultToMainInbox(input: {
  readonly db: DatabaseSync;
  readonly spec: Pick<WorkerTaskSpec, 'runId' | 'threadId' | 'title'>;
  readonly result: WorkerRunResult;
  readonly subagentName?: string | undefined;
  readonly nowIso?: string | undefined;
}): { readonly agentMessageId: string; readonly inboxItemId: string } {
  const nowIso = input.nowIso ?? new Date().toISOString();
  const kind =
    input.result.status === 'completed'
      ? 'done'
      : input.result.status === 'interrupted'
        ? 'question'
        : 'error';
  const content =
    input.result.summary.trim() ||
    input.result.errorMessage ||
    `ACP subagent "${input.spec.title}" ended with status ${input.result.status}.`;
  const deliverables = input.result.artifacts.slice(0, 32).map((art) => ({
    kind: (art.isBoard ? 'board' : art.libraryItemId ? 'library_item' : 'file') as
      | 'file'
      | 'board'
      | 'media'
      | 'library_item',
    title: art.title.slice(0, 200),
    path: art.path.slice(0, 512),
    ...(art.libraryItemId ? { library_item_id: art.libraryItemId } : {}),
    ...(art.boardId ? { board_id: art.boardId } : {}),
    ...(art.mimeType ? { mime_type: art.mimeType } : {}),
  }));
  const agentMsg = insertAgentMessage(input.db, {
    threadId: input.spec.threadId,
    runId: input.spec.runId,
    fromRole: 'subagent',
    fromAgentId: input.subagentName ?? input.spec.runId,
    toRole: 'main',
    toAgentId: 'main',
    kind,
    content,
    deliverables,
    metadata: {
      runtime_backend: 'acp',
      status: input.result.status,
      ...(input.result.errorCode ? { error_code: input.result.errorCode } : {}),
    },
    createdAt: nowIso,
  });
  const enqueued = enqueueInboxItem(input.db, {
    threadId: input.spec.threadId,
    kind: 'subagent_message',
    senderRole: 'subagent',
    senderId: input.subagentName ?? input.spec.runId,
    sourceRunId: input.spec.runId,
    dedupeKey: `acp_result:${input.spec.runId}:${agentMsg.id}`,
    payload: {
      agent_message_id: agentMsg.id,
      run_id: input.spec.runId,
      subagent_name: input.subagentName ?? input.spec.runId,
      runtime_backend: 'acp',
      kind,
      content,
      deliverables,
      status: input.result.status,
      ...(input.result.errorCode ? { error_code: input.result.errorCode } : {}),
    },
    nowIso,
  });
  return { agentMessageId: agentMsg.id, inboxItemId: enqueued.item.id };
}

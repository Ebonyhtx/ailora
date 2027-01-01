import { resolve } from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import type { ToolSet } from 'ai';
import {
  AiloraError,
  SANDBOX_SKILLS_ENV_VAR,
  SANDBOX_SKILLS_MOUNT_ROOT,
  WORKER_SANDBOX_INLINE_MAX_BYTES,
  WORKER_SANDBOX_INLINE_MAX_LINES,
  getToolDefinition,
  type CheckpointSpend,
  type CustomSubagentToolConfig,
  type HumanCheckpointRequest,
  type ModelModalCapabilities,
  type SkillMount,
  type SubagentTemplate,
} from '@ailora/protocol';
import type { AudioTranscriberLike } from '../../capabilities/index.js';
import type { TemporaryVisualObservationInput } from '../../config/context-masking.js';
import { resolveCanonicalSkillsStoreRoot } from '../../config/shared-workspace.js';
import { withImmediateTx } from '../../db/index.js';
import type { ApiProtocol } from '../../llm/index.js';
import type { WorkerApprovalRequest, WorkerDeliverable } from '../adapter.js';
import type {
  FfmpegKeyframesRunnerPort,
  FfprobeRunnerPort,
  LibraryItemReaderPort,
  LocalAsrRunnerPort,
  PdfTextExtractorPort,
  VisionFallbackModelPort,
} from '../multimodal-read.js';
import {
  discoverSkillCatalog,
  resolveEnabledSkillMountsForWorker,
  resolveSkillAccessScope,
  type DiscoveredSkillEntry,
  type SkillAccessScope,
} from '../skill-catalog.js';

// ADR-0122: dual-representation CodeAct shell output budget (200 lines / 12 KiB
// inline; oversized output spills in full to `tasks/<run-id>/tool-outputs/*` for targeted `read`).
export const WORKER_SANDBOX_OUTPUT_BUDGET = {
  maxLines: WORKER_SANDBOX_INLINE_MAX_LINES,
  maxBytes: WORKER_SANDBOX_INLINE_MAX_BYTES,
} as const;

/** Model-facing receipt path stays workspace-relative to keep tool results compact. */
export function workerDisplayPath(relPosix: string, workspaceSubdir: string): string {
  const clean = relPosix.replace(/^\/+/, '');
  const prefix = workspaceSubdir.replace(/^\/+|\/+$/g, '') + '/';
  return clean.startsWith(prefix) ? clean.slice(prefix.length) : clean;
}

export interface PendingCheckpointState {
  readonly request: HumanCheckpointRequest;
  readonly payment_request?: WorkerApprovalRequest | undefined;
  readonly merge_payment?: boolean | undefined;
  readonly spend_fingerprint?: string | undefined;
}

export interface PendingPaymentReconfirmState {
  readonly checkpoint_id: string;
  readonly spend_fingerprint: string;
  readonly spend: CheckpointSpend;
  readonly payment_request: WorkerApprovalRequest;
  readonly previous_approval_id?: string | null | undefined;
}

export interface PendingBrowserTakeoverState {
  readonly session_id: string;
  readonly reason: string;
  readonly site?: string | undefined;
  readonly url?: string | undefined;
}

export interface WorkerToolsSessionState {
  readonly readHashes: Map<string, string>;
  readonly writtenPaths: Set<string>;
  /** Files authored or edited in this attempt; broad unchanged re-reads reuse metadata instead of duplicating content. */
  readonly writtenContentHashes: Map<string, string>;
  readonly deliverables: WorkerDeliverable[];
  finishSummary: string | null;
  finishAccepted: boolean;
  pendingApproval: WorkerApprovalRequest | null;
  pendingCheckpoint: PendingCheckpointState | null;
  pendingPaymentReconfirm: PendingPaymentReconfirmState | null;
  pendingBrowserTakeover: PendingBrowserTakeoverState | null;
  activeSkillScope: SkillAccessScope | null;
  /** Fail-closed latch when a scope change could not quiesce prior persistent sandbox jobs. */
  sandboxScopeCleanupFailed: boolean;
  toolCalls: number;
  readonly capabilityBlockedEvents: Array<{ readonly code: string; readonly detail: string }>;
}

/**
 * Defense-in-depth admission check for worker/verifier tool sessions: a tool must be in
 * the role profile and (when registered) use durable worker execution, never a main-only
 * inline conversation execution mode.
 */
export function shouldExposeWorkerSessionTool(
  name: string,
  allowedToolNames: ReadonlySet<string>,
): boolean {
  if (!allowedToolNames.has(name)) return false;
  const meta = getToolDefinition(name)?.metadata;
  return !meta || meta.execution === 'durable';
}

// Framework completion/planning tools never perform capability work, so an active skill
// allowlist must not trap a worker unable to finish or update its plan.
export const SKILL_SCOPE_EXEMPT_TOOLS = new Set([
  'read_skill',
  'finish',
  'send_message',
  'update_plan',
  'request_human_checkpoint',
]);

// Scope activation and every sandbox/persistent-job control call share one per-session mutex so
// AI SDK parallel tool calls cannot capture a wider scope before read_skill narrows it.
export const TOOL_SCOPE_MUTEX_NAMES = new Set([
  'read_skill',
  'shell',
  'shell_job',
  'shell_job_start',
  'shell_job_poll',
  'shell_job_write',
  'shell_job_kill',
  'run_tests',
  'run_build',
]);

export const SANDBOX_TOOLS_BLOCKED_ON_SCOPE_CLEANUP_FAILURE = new Set([
  'shell',
  'shell_job',
  'shell_job_start',
  'shell_job_poll',
  'shell_job_write',
  'run_tests',
  'run_build',
]);

export interface CanonicalHostSkillsStoreResolution {
  readonly hostPluginsRoot: string;
  readonly mountRoot: string;
  readonly envVar: string;
  readonly activeSkillsDir: string;
  readonly readOnly: true;
  readonly mounts: readonly SkillMount[];
  readonly skills: readonly DiscoveredSkillEntry[];
}

/**
 * Resolves the single canonical host plugin/skill store read-only (`<dataDir>/workspace/plugins`
 * + `plugins`/`plugin_components`, exposed via `$AILORA_SKILLS_DIR` / `/skills:ro`) for Main and
 * all subagent templates. Never uses or creates a duplicate `<dataDir>/workspace/skills/` folder.
 */
export function resolveCanonicalHostSkillsStore(input: {
  readonly dataDir: string;
  readonly db?: DatabaseSync | undefined;
  readonly env?: NodeJS.ProcessEnv | undefined;
}): CanonicalHostSkillsStoreResolution {
  const hostPluginsRoot = resolveCanonicalSkillsStoreRoot(input.dataDir);
  const envSkillsDir = input.env?.[SANDBOX_SKILLS_ENV_VAR]?.trim();
  const activeSkillsDir = envSkillsDir ? resolve(envSkillsDir) : SANDBOX_SKILLS_MOUNT_ROOT;
  return {
    hostPluginsRoot,
    mountRoot: SANDBOX_SKILLS_MOUNT_ROOT,
    envVar: SANDBOX_SKILLS_ENV_VAR,
    activeSkillsDir,
    readOnly: true,
    mounts: resolveEnabledSkillMountsForWorker(input.dataDir, input.db),
    skills: discoverSkillCatalog(input.dataDir, input.db),
  };
}

export const SCOPE_POSTCHECK_TOOLS = new Set(['shell', 'run_tests', 'run_build']);

const SANDBOX_JOB_SCOPE_CONTEXT_PREFIX = 'sandbox_job_scope:';
const SANDBOX_SCOPE_CLEANUP_LATCH_CONTEXT_KEY = 'sandbox_scope_cleanup_latch';

// Typed pre-start rejections occur before the broker captures a persistent job handle; the
// durable row is closed without attempting a broker kill that would only fail policy again.
export const SANDBOX_PRE_START_REJECTION_CODES = new Set([
  'ERR_POLICY_DENIED',
  'ERR_APPROVAL_DENIED',
  'ERR_APPROVAL_REQUIRED',
  'ERR_APPROVAL_EXPIRED',
  'ERR_APPROVAL_MISMATCH',
  'ERR_VALIDATION',
  'ERR_SANDBOX_PATH_VIOLATION',
  'ERR_SANDBOX_BUILD_NETWORK_DISABLED',
]);

/**
 * ADR-0084 deterministic policy denial contract. Worker tools return the same structured
 * shape for local capability-boundary denials and PermissionEngine scope denials so the
 * worker can replan or stop honestly; every denial is audited exactly once.
 */
const WORKER_POLICY_DENIAL_COPY: Readonly<
  Record<
    string,
    { readonly message: string; readonly agentFeedback: string; readonly userSummary: string }
  >
> = {
  workspace_path_outside: {
    message: 'The requested path is outside the current task workspace',
    agentFeedback:
      'This file path is outside the current task workspace. Use workspace-relative paths inside the task workspace, or report back to the user instead of retrying outside it.',
    userSummary: '这个操作访问了任务工作区之外的路径，已经拦下。',
  },
  package_identity_unresolved: {
    message: 'No declared dependency manifest or lockfile identity could be resolved',
    agentFeedback:
      'No declared manifest or lockfile dependency identity could be resolved deterministically. Do not guess or install undeclared packages; declare the dependency in the project manifest or report back to the user.',
    userSummary: '这个依赖安装没有已声明的清单可核对，已经拦下。',
  },
  cross_task_path_forbidden: {
    message: 'Worker file tools cannot access tasks/ paths',
    agentFeedback:
      'Workers cannot access another task via tasks/ paths. Stay inside the current task workspace or report back to the user.',
    userSummary: '这个操作尝试访问其他任务目录，已经拦下。',
  },
  library_path_forbidden: {
    message: 'Workers cannot access Collection items via file paths',
    agentFeedback:
      'Workers cannot access library/ via file paths. Use read("library://<item-id>") with a library item id, or work inside the current task workspace.',
    userSummary: '这个操作尝试通过文件路径访问收藏内容，已经拦下。',
  },
  memory_path_forbidden: {
    message: 'Workers cannot access memory/ or notes/ paths directly',
    agentFeedback:
      'Worker file tools cannot read or write memory/ or notes/ directly. Stay inside the current task workspace or report back to the user.',
    userSummary: '这个操作尝试访问记忆或笔记目录，已经拦下。',
  },
  protected_path_forbidden: {
    message: 'Protected credential or database paths cannot be accessed',
    agentFeedback:
      'This path is protected (credentials, vault, or database files) and cannot be accessed by worker file tools. Do not retry; report back to the user.',
    userSummary: '这个操作访问了受保护的凭据或数据文件，已经拦下。',
  },
  workspace_scope_forbidden: {
    message: 'Workers may only inspect files inside the current task workspace',
    agentFeedback:
      'Workers may only glob or grep inside the current task workspace. Use read("library://<item-id>") for Collection items, or report back to the user instead of retrying another scope.',
    userSummary: '这个操作尝试在任务工作区之外检索文件，已经拦下。',
  },
  browser_action_blocked: {
    message: 'Browser action was blocked by the structured-effect host guard',
    agentFeedback:
      'The browser action produced an unexpected or unauthorized external effect and was blocked. Do not retry the same action; report it back to the user.',
    userSummary: '浏览器操作触发了未获授权的外部效果，已经拦下。',
  },
  browser_origin_unresolved: {
    message: 'Browser interaction origin could not be determined safely',
    agentFeedback:
      'The browser interaction origin could not be determined safely. Do not guess the site or retry; report back to the user instead.',
    userSummary: '浏览器操作无法确认目标网站，已经拦下。',
  },
  approval_invalid: {
    message: 'The supplied approval is invalid, expired, or already consumed',
    agentFeedback:
      'The approval you supplied is no longer valid for this action. Do not reuse approval ids; request a fresh confirmation or report back to the user.',
    userSummary: '这次操作引用的确认已经失效或不可用，已经拦下。',
  },
  skill_scope_changed: {
    message: 'The active skill scope changed after this sandbox job started',
    agentFeedback:
      'The active skill/egress scope changed after this sandbox job started, so it can no longer be driven. Start a new job under the current scope or report back to the user.',
    userSummary: '技能范围已经变化，之前启动的后台任务不再允许继续操作，已经拦下。',
  },
  read_only_workspace: {
    message: 'This agent template is read-only and cannot modify workspace files',
    agentFeedback:
      'This agent runs in read-only mode (for example the research template) and cannot write, edit, patch, or restore workspace files. Return findings via send_message instead.',
    userSummary: '当前子助手处于只读模式，不允许写入或修改工作区文件，已经拦下。',
  },
  canonical_skills_store_read_only: {
    message:
      'The canonical host plugin/skill store is mounted read-only; use manage_plugins to install or update skills',
    agentFeedback:
      'Direct writes to the canonical host plugin/skill store are forbidden. Use `manage_plugins` (through the user confirmation flow) to install, edit, or toggle skills/plugins.',
    userSummary: '系统插件与技能目录为只读挂载，不能直接写入文件，请通过插件管理流程变更。',
  },
  inbound_email_main_write_forbidden: {
    message: 'Inbound-email-tainted main turns cannot write or edit workspace files directly',
    agentFeedback:
      'This turn originated from an untrusted inbound email. Direct file writes/edits on main are blocked fail-closed; spawn a sandboxed subagent if approved work is needed, or answer without modifying workspace files.',
    userSummary: '来自外部邮件的回合不允许直接写入或修改工作区文件，已经拦下。',
  },
  inbound_email_main_publish_forbidden: {
    message: 'Inbound-email-tainted main turns cannot publish files or apps to Collection directly',
    agentFeedback:
      'This turn originated from an untrusted inbound email. Publishing files or apps directly from main is blocked fail-closed.',
    userSummary: '来自外部邮件的回合不允许直接发布内容到收藏或应用，已经拦下。',
  },
  inbound_email_shared_control_dir_forbidden: {
    message:
      'Inbound-email-tainted runs cannot write or edit shared workspace/tools or workspace/agents directories',
    agentFeedback:
      'This run originated from an untrusted inbound email and cannot write to shared workspace/tools or workspace/agents directories. Stay strictly inside your isolated run directory.',
    userSummary: '来自外部邮件的任务不允许写入共享工具或代理模板目录，已经拦下。',
  },
  policy_denied: {
    message: 'This action is not allowed by the current permission scope',
    agentFeedback:
      'This action is outside the current permission scope. Replan within the handed-over scope or report back to the user instead of retrying the same request.',
    userSummary: '这个操作超出了当前权限范围，已经拦下。',
  },
};

export function buildWorkerPolicyDenialResult(input: {
  readonly reasonCode: string;
  readonly message?: string | undefined;
  readonly agentFeedback?: string | undefined;
  readonly userSummary?: string | undefined;
  readonly extra?: Readonly<Record<string, unknown>> | undefined;
}): Record<string, unknown> {
  const copy =
    WORKER_POLICY_DENIAL_COPY[input.reasonCode] ?? WORKER_POLICY_DENIAL_COPY.policy_denied!;
  return {
    ok: false,
    code: 'ERR_POLICY_DENIED',
    error_code: 'ERR_POLICY_DENIED',
    reason_code: input.reasonCode,
    error: input.message || copy.message,
    agent_feedback: input.agentFeedback || copy.agentFeedback,
    user_summary: input.userSummary || copy.userSummary,
    ...(input.extra ?? {}),
  };
}

export const NON_RETRYABLE_SANDBOX_CAPABILITY_ERROR_CODES = new Set<string>([
  'ERR_SANDBOX_BUILD_NETWORK_DISABLED',
  'ERR_SANDBOX_PACKAGE_NETWORK_DISABLED',
  'ERR_SANDBOX_PACKAGE_REGISTRY_MISSING',
  'ERR_SANDBOX_PACKAGE_REGISTRY_INVALID',
  'ERR_SANDBOX_PACKAGE_CACHE_MISSING',
  'ERR_SANDBOX_IMAGE_MISSING',
  'ERR_SANDBOX_BROKER_UNAVAILABLE',
]);

export function friendlySandboxError(err: unknown): string {
  if (err instanceof AiloraError) {
    switch (err.code) {
      case 'ERR_SANDBOX_BUILD_NETWORK_DISABLED':
      case 'ERR_SANDBOX_PACKAGE_NETWORK_DISABLED':
        return '此部署已关闭沙盒构建网络（AILORA_SANDBOX_ALLOW_BUILD_NETWORK=false），当前环境无法联网下载依赖；不要反复重试，也不要改用 CDN 外链或伪造第三方库，请明确向用户说明环境配置并提供无需外部包的替代方案。';
      case 'ERR_SANDBOX_PACKAGE_REGISTRY_MISSING':
      case 'ERR_SANDBOX_PACKAGE_REGISTRY_INVALID':
        return '沙盒构建网络未就绪，当前环境无法下载依赖；这不是命令写错，不要反复重试，请明确向用户报告环境阻塞。';
      case 'ERR_SANDBOX_PACKAGE_CACHE_MISSING':
        return '沙盒缓存目录未挂载，暂时无法写入共享缓存；不要反复重试，请明确向用户报告环境阻塞。';
      case 'ERR_SANDBOX_IMAGE_MISSING':
        return '沙盒镜像尚未就绪，暂时无法运行沙盒命令；请让管理员先构建或拉取沙盒镜像，不要反复重试。';
      default:
        return err.message;
    }
  }
  return err instanceof Error ? err.message : 'Sandbox command failed';
}

export function sandboxCapabilityFeedback(code: string): string {
  if (code === 'ERR_SANDBOX_BUILD_NETWORK_DISABLED' || code.startsWith('ERR_SANDBOX_PACKAGE_')) {
    return 'Sandbox build network is disabled in this deployment (non-retryable). Do not probe network/DNS via shell, do not fall back to external CDN URLs, and do not fake an uninstalled third-party library; use already-present local tools/files or report the blocker honestly.';
  }
  return 'The isolated sandbox capability is unavailable in this deployment (non-retryable). Do not retry sandbox commands; continue with workspace file tools or report the blocker honestly.';
}

export interface BuiltinWorkerToolsOptions {
  readonly audioTranscriber?: AudioTranscriberLike | undefined;
  readonly template?: SubagentTemplate | undefined;
  readonly readOnly?: boolean | undefined;
  readonly hasEnabledMcpServers?: boolean | undefined;
  readonly customTemplateConfig?: CustomSubagentToolConfig | undefined;
  readonly extraTools?: ToolSet | undefined;
  readonly apiProtocol?: ApiProtocol | undefined;
  readonly modelCapabilities?: ModelModalCapabilities | undefined;
  readonly spillDir?: string | undefined;
  readonly mediaScratchDir?: string | undefined;
  readonly libraryReader?: LibraryItemReaderPort | undefined;
  readonly pdfTextExtractor?: PdfTextExtractorPort | undefined;
  readonly localAsrRunner?: LocalAsrRunnerPort | undefined;
  readonly ffprobeRunner?: FfprobeRunnerPort | undefined;
  readonly ffmpegKeyframesRunner?: FfmpegKeyframesRunnerPort | undefined;
  readonly visionFallbackModel?: VisionFallbackModelPort | undefined;
  readonly onPendingVisualObservation?:
    ((obs: TemporaryVisualObservationInput) => void) | undefined;
  readonly onCapabilityBlocked?: (event: {
    readonly toolName: string;
    readonly code?: string | undefined;
    readonly detail?: string | undefined;
  }) => void;
}

const ACTIVE_SKILL_SCOPE_CONTEXT_KEY = 'active_skill_scope';

export function intersectStringLists(
  previous: readonly string[],
  next: readonly string[],
): readonly string[] {
  const allowed = new Set(next);
  return [...new Set(previous)].filter((entry) => allowed.has(entry));
}

/**
 * Skill activation is monotonic within a run: reading another playbook can only intersect the
 * active `allowed_tools`/`egress_domains`, never widen a custom or system scope back to the
 * unrestricted worker surface (ADR-0034/0062/0088).
 */
export function mergeSkillScopes(
  previous: SkillAccessScope | null,
  next: SkillAccessScope,
): SkillAccessScope {
  if (!previous) return next;
  return {
    slug: next.slug,
    name: next.name,
    allowed_tools: intersectStringLists(previous.allowed_tools, next.allowed_tools),
    egress_domains: intersectStringLists(previous.egress_domains, next.egress_domains),
    verified: previous.verified && next.verified,
    custom: previous.custom || next.custom,
  };
}

export function skillScopeFingerprint(scope: SkillAccessScope | null): string {
  if (!scope) return 'none';
  return JSON.stringify({
    allowed_tools: [...new Set(scope.allowed_tools)].sort(),
    egress_domains: [...new Set(scope.egress_domains)].sort(),
    verified: scope.verified,
    custom: scope.custom,
  });
}

export function parsePersistedSkillScope(raw: string): SkillAccessScope | null {
  try {
    const parsed = JSON.parse(raw) as Record<string, unknown>;
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return null;
    const slug = parsed['slug'];
    const name = parsed['name'];
    const allowedTools = parsed['allowed_tools'];
    const egressDomains = parsed['egress_domains'];
    const verified = parsed['verified'];
    const custom = parsed['custom'];
    if (
      typeof slug !== 'string' ||
      typeof name !== 'string' ||
      !Array.isArray(allowedTools) ||
      !allowedTools.every((entry) => typeof entry === 'string') ||
      !Array.isArray(egressDomains) ||
      !egressDomains.every((entry) => typeof entry === 'string') ||
      typeof verified !== 'boolean' ||
      typeof custom !== 'boolean'
    ) {
      return null;
    }
    return {
      slug: slug.slice(0, 64),
      name: name.slice(0, 120),
      allowed_tools: allowedTools.slice(0, 64).map((entry) => entry.slice(0, 128)),
      egress_domains: egressDomains.slice(0, 64).map((entry) => entry.slice(0, 255)),
      verified,
      custom,
    };
  } catch {
    return null;
  }
}

export function unavailableSkillScope(label: string): SkillAccessScope {
  return {
    slug: label.slice(0, 64),
    name: `Unavailable skill ${label}`.slice(0, 120),
    allowed_tools: [],
    egress_domains: [],
    verified: true,
    custom: true,
  };
}

export function loadRestoredActiveSkillScope(
  db: DatabaseSync,
  runId: string,
  dataDir: string,
): SkillAccessScope | null {
  try {
    const stored = db
      .prepare('SELECT value_json FROM run_context WHERE run_id = ? AND key = ?')
      .get(runId, ACTIVE_SKILL_SCOPE_CONTEXT_KEY) as { value_json: string } | undefined;
    if (stored) {
      const parsed = parsePersistedSkillScope(stored.value_json);
      // A persisted scope that cannot be decoded must not widen back to the full toolbox.
      return parsed ?? unavailableSkillScope('corrupt-active-scope');
    }
    // Upgrade compatibility: older runs persisted only the slug. Restore custom-skill
    // containment from the live catalog; system playbook slugs stay non-restrictive as before.
    const legacy = db
      .prepare("SELECT value_json FROM run_context WHERE run_id = ? AND key = 'active_skill_slug'")
      .get(runId) as { value_json: string } | undefined;
    if (!legacy) return null;
    let parsedLegacy: unknown;
    try {
      parsedLegacy = JSON.parse(legacy.value_json);
    } catch {
      return unavailableSkillScope('corrupt-active-skill');
    }
    if (
      !parsedLegacy ||
      typeof parsedLegacy !== 'object' ||
      Array.isArray(parsedLegacy) ||
      typeof (parsedLegacy as { slug?: unknown }).slug !== 'string' ||
      !(parsedLegacy as { slug: string }).slug.trim()
    ) {
      return unavailableSkillScope('corrupt-active-skill');
    }
    const slug = (parsedLegacy as { slug: string }).slug.trim();
    const resolved = resolveSkillAccessScope({
      dataDir,
      db,
      slug,
    });
    if (resolved) return resolved.custom ? resolved : null;
    // Upgrade compatibility fail-closed: a legacy run that activated a now-missing custom
    // skill must not silently regain the unrestricted worker surface on resume.
    return unavailableSkillScope(slug);
  } catch (error) {
    // Minimal test harnesses without run_context tables behave as before; any other read
    // failure must not widen a run back to the full toolbox.
    if (error instanceof Error && /no such table:\s*run_context/i.test(error.message)) return null;
    return unavailableSkillScope('active-scope-read-error');
  }
}

export function persistActiveSkillActivation(
  db: DatabaseSync,
  runId: string,
  scope: SkillAccessScope,
): void {
  try {
    const nowIso = new Date().toISOString();
    withImmediateTx(db, () => {
      db.prepare(
        `INSERT INTO run_context (run_id, key, value_json, updated_at)
         VALUES (?, 'active_skill_slug', ?, ?)
         ON CONFLICT(run_id, key) DO UPDATE SET
           value_json = excluded.value_json, updated_at = excluded.updated_at`,
      ).run(runId, JSON.stringify({ slug: scope.slug }), nowIso);
      db.prepare(
        `INSERT INTO run_context (run_id, key, value_json, updated_at)
         VALUES (?, ?, ?, ?)
         ON CONFLICT(run_id, key) DO UPDATE SET
           value_json = excluded.value_json, updated_at = excluded.updated_at`,
      ).run(runId, ACTIVE_SKILL_SCOPE_CONTEXT_KEY, JSON.stringify(scope), nowIso);
    });
  } catch {
    // Best-effort outcome attribution/continuity; never block skill activation.
  }
}

export function persistSandboxJobScope(
  db: DatabaseSync,
  runId: string,
  jobId: string,
  fingerprint: string,
): void {
  db.prepare(
    `INSERT INTO run_context (run_id, key, value_json, updated_at)
     VALUES (?, ?, ?, ?)
     ON CONFLICT(run_id, key) DO UPDATE SET
       value_json = excluded.value_json, updated_at = excluded.updated_at`,
  ).run(
    runId,
    `${SANDBOX_JOB_SCOPE_CONTEXT_PREFIX}${jobId}`,
    JSON.stringify({ fingerprint }),
    new Date().toISOString(),
  );
}

export function persistSandboxScopeCleanupLatch(
  db: DatabaseSync,
  runId: string,
  failed: boolean,
): void {
  try {
    if (failed) {
      db.prepare(
        `INSERT INTO run_context (run_id, key, value_json, updated_at)
         VALUES (?, ?, ?, ?)
         ON CONFLICT(run_id, key) DO UPDATE SET
           value_json = excluded.value_json, updated_at = excluded.updated_at`,
      ).run(
        runId,
        SANDBOX_SCOPE_CLEANUP_LATCH_CONTEXT_KEY,
        JSON.stringify({ failed: true }),
        new Date().toISOString(),
      );
      return;
    }
    db.prepare('DELETE FROM run_context WHERE run_id = ? AND key = ?').run(
      runId,
      SANDBOX_SCOPE_CLEANUP_LATCH_CONTEXT_KEY,
    );
  } catch {
    // Best-effort durability; active mismatched rows are re-detected on restore.
  }
}

export function loadSandboxScopeCleanupLatch(db: DatabaseSync, runId: string): boolean {
  try {
    const row = db
      .prepare('SELECT value_json FROM run_context WHERE run_id = ? AND key = ?')
      .get(runId, SANDBOX_SCOPE_CLEANUP_LATCH_CONTEXT_KEY) as { value_json: string } | undefined;
    if (!row) return false;
    try {
      const parsed = JSON.parse(row.value_json) as { failed?: unknown };
      return parsed.failed !== false;
    } catch {
      return true;
    }
  } catch {
    return false;
  }
}

export function readSandboxJobScopeFingerprint(
  db: DatabaseSync,
  runId: string,
  jobId: string,
): { readonly found: boolean; readonly fingerprint: string | null } {
  try {
    const row = db
      .prepare('SELECT value_json FROM run_context WHERE run_id = ? AND key = ?')
      .get(runId, `${SANDBOX_JOB_SCOPE_CONTEXT_PREFIX}${jobId}`) as
      { value_json: string } | undefined;
    if (!row) return { found: false, fingerprint: null };
    const parsed = JSON.parse(row.value_json) as { fingerprint?: unknown };
    return {
      found: true,
      fingerprint: typeof parsed.fingerprint === 'string' ? parsed.fingerprint : null,
    };
  } catch {
    return { found: true, fingerprint: null };
  }
}

export function sandboxJobScopeDenial(
  db: DatabaseSync,
  runId: string,
  jobId: string,
  activeSkillScope: SkillAccessScope | null,
): Record<string, unknown> | null {
  const current = skillScopeFingerprint(activeSkillScope);
  const stored = readSandboxJobScopeFingerprint(db, runId, jobId);
  if (!stored.found) {
    // Jobs started before scope fingerprinting are only valid under the unrestricted surface.
    if (activeSkillScope === null) return null;
    return {
      ok: false,
      skill_scope_changed: true,
      error:
        'This sandbox job predates the active skill scope and cannot be driven under a narrowed scope.',
    };
  }
  if (stored.fingerprint !== current) {
    return {
      ok: false,
      skill_scope_changed: true,
      error:
        'The active skill/egress scope changed after this sandbox job started; start a new job or report back to the user.',
    };
  }
  return null;
}

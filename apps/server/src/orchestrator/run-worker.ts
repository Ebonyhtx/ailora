import { createHash, randomUUID } from 'node:crypto';
import { existsSync, readFileSync, statSync } from 'node:fs';
import { resolve } from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import {
  AiloraError,
  AppIconSpecSchema,
  BoardManifestSchema,
  DEFAULT_SANDBOX_IMAGE,
  MAX_BOARD_HTML_BYTES,
  canonicalSpendFingerprint,
  formatApprovalDestinationLabel,
  normalizeEmailAddress,
  USER_PAUSE_ABORT_REASON,
  WORKER_HEARTBEAT_INTERVAL_MS,
  type BrowserSessionPort,
  type ProgressState,
  type SandboxRuntimeStatus,
  type WorkerAdapterKind,
} from '@ailora/protocol';
import {
  CheckpointStore,
  PreapprovalStore,
  buildApprovalAutonomyOffers,
  buildSpendCheckpointRequest,
  writeApprovalCardInTx,
  type ApprovalGate,
} from '../approval/index.js';
import {
  deriveBuildProfileCapability,
  derivePackageProfileCapability,
  type BuildProfileCapability,
  type EmailConnector,
  type GitHubConnector,
  type HostHttpConnector,
  type PackageProfileCapability,
  type SandboxBrokerClient,
} from '../capabilities/index.js';
import { resolveSafeDataPath } from '../config/workspace-fs.js';
import {
  purgeUnreferencedLibraryStoragePath,
  verifyStoredBundle,
} from '../config/bundle-static.js';
import {
  appendAuditLog,
  appendEventLog,
  applySingleFileLibraryChange,
  commitGoalChanges,
  createInitialLibraryRevision,
  ensureGoalWorkspace,
  getBriefRevisionStatus,
  getRunBriefVersion,
  isLibraryRevisionEligibleContent,
  isLibraryRevisionEligibleMetadata,
  materializeGoalWorkspace,
  readCurrentLibraryItemBytes,
  parseAcceptanceCriteriaJson,
  parseJsonPreservingOverflow,
  pruneLibraryRevisionFilesForItem,
  stringifyJsonPreservingOverflow,
  validateGoalWorkspacePath,
  withImmediateTx,
  writeCurrentLibraryFileAtomic,
  writeCurrentLibraryFileUnversionedAtomic,
  type CommitGoalChangesResult,
} from '../db/index.js';
import { projectModelText, type ModelGateway } from '../llm/index.js';
import {
  BuiltinGeneralWorkerAdapter,
  WorkerRegistry,
  getNextStepIndex,
  recordWorkerStepRow,
  WorkerRuntimeRegistry,
  wrapBuiltinAdapter,
  containsCspBlockedEval,
  extractCleanBoardHtml,
  generateBoardHtmlDetailed,
  sanitizeBoardHtml,
  terminateActiveSandboxJobsForRun,
  type WorkerDeliverable,
  type WorkerDeskBridge,
  type WorkerExecutionContext,
  type WorkerMcpBridge,
  type WorkerRunResult,
  type WorkerSteerMessage,
} from '../worker/index.js';
import { WatchObserver } from '../watch/index.js';
import type { RunRow, RunStore } from './checkpointer.js';
import {
  ACCEPTANCE_BUDGET_RESUME_DELIVERABLES_KEY,
  ACCEPTANCE_PENDING_GATE_DELIVERABLES_KEY,
  persistApprovalBlockedHandoff,
  persistCheckpointBlockedHandoff,
  presentSopOutcome,
  recordToolDispatchedVerifierDecision,
  runAcceptancePipeline,
  type AcceptancePresentationCallback,
} from './acceptance/index.js';
import { normalizeRunAgentRole } from './agent-roles.js';
import {
  boardSourceTagsForRun,
  parseBoardDeclaredActions,
  syncBoardActionRoutines,
} from './app-actions-service.js';
import { ConcurrentRunPool } from './pool.js';
import type { RuntimeProgressCallback } from './progress-events.js';
import { RouterSignalBus } from './signal-bus.js';

export {
  containsCspBlockedEval,
  extractCleanBoardHtml,
  generateBoardHtmlDetailed,
  sanitizeBoardHtml,
};

function finalSummaryForCommit(text: string | null | undefined): string | undefined {
  const projected = projectModelText(text ?? '').trim();
  return projected ? projected.slice(0, 1000) : undefined;
}

export type BuiltInSopId =
  'sop.digest.daily' | 'sop.review.weekly' | 'sop.library.triage' | 'sop.reminder.deliver';

/**
 * A pipeline human gate (declared checkpoint or delivery confirmation) suspends acceptance after
 * the worker already finished successfully. When the user approves it without comments/changes,
 * replaying the completed finish state is sufficient; re-invoking the worker model would only
 * re-read or needlessly re-edit confirmed deliverables and duplicate evaluator work.
 */
function hasPendingWorkerInput(db: DatabaseSync, runId: string): boolean {
  // A replay may only reuse the old finish deliverables when no newer instruction or brief
  // revision arrived while waiting. Steers and brief updates are durable inputs the worker model
  // must still consume, so any pending change forces a real run.
  if (getBriefRevisionStatus(db, runId).pending) return true;
  const pendingSteer = db
    .prepare(
      `SELECT 1 AS present FROM router_signals
       WHERE run_id = ? AND signal_type = 'worker.steer' AND status = 'pending'
       LIMIT 1`,
    )
    .get(runId) as { present?: number } | undefined;
  return Boolean(pendingSteer);
}

function lastWorkerLifecycleCompleted(db: DatabaseSync, runId: string): boolean {
  const lastLifecycle = db
    .prepare(
      `SELECT capability, status FROM run_steps
       WHERE run_id = ? AND capability IN ('worker.start', 'worker.complete')
       ORDER BY step_index DESC, rowid DESC LIMIT 1`,
    )
    .get(runId) as { capability?: string; status?: string } | undefined;
  return lastLifecycle?.capability === 'worker.complete' && lastLifecycle.status === 'succeeded';
}

export function shouldSkipWorkerModelOnApprovedCheckpointResume(params: {
  readonly db: DatabaseSync;
  readonly runId: string;
  readonly resumedCheckpoints: readonly {
    readonly status: 'approved' | 'changes_requested';
    readonly decision_comment: string | null;
  }[];
}): boolean {
  const { resumedCheckpoints } = params;
  if (resumedCheckpoints.length === 0) return false;
  const allCleanApprovals = resumedCheckpoints.every(
    (checkpoint) =>
      checkpoint.status === 'approved' &&
      (checkpoint.decision_comment === null || checkpoint.decision_comment.trim().length === 0),
  );
  if (!allCleanApprovals) return false;
  if (hasPendingWorkerInput(params.db, params.runId)) return false;
  return lastWorkerLifecycleCompleted(params.db, params.runId);
}

/**
 * Budget-checkpoint resume replays the preserved finish deliverables and re-runs only the
 * acceptance pipeline under the raised budget. Any pending steer, brief revision, human gate
 * decision or incomplete worker lifecycle forces a real worker run instead of a stale replay.
 */
export function shouldSkipWorkerModelOnBudgetCheckpointResume(params: {
  readonly db: DatabaseSync;
  readonly runId: string;
  readonly resumedCheckpoints: readonly {
    readonly status: 'approved' | 'changes_requested';
    readonly decision_comment: string | null;
  }[];
}): boolean {
  if (params.resumedCheckpoints.length > 0) return false;
  if (hasPendingWorkerInput(params.db, params.runId)) return false;
  return lastWorkerLifecycleCompleted(params.db, params.runId);
}

function loadReplayDeliverables(
  db: DatabaseSync,
  runId: string,
  key: string,
): readonly WorkerDeliverable[] | null {
  const row = db
    .prepare('SELECT value_json FROM run_context WHERE run_id = ? AND key = ?')
    .get(runId, key) as { value_json: string } | undefined;
  if (!row) return null;
  try {
    const parsed = JSON.parse(row.value_json) as unknown;
    if (!Array.isArray(parsed)) return null;
    const valid = parsed.every((item) => {
      if (!item || typeof item !== 'object' || Array.isArray(item)) return false;
      const record = item as Record<string, unknown>;
      return (
        typeof record['path'] === 'string' &&
        typeof record['title'] === 'string' &&
        typeof record['artifactKind'] === 'string' &&
        typeof record['mimeType'] === 'string' &&
        typeof record['bytes'] === 'number'
      );
    });
    return valid ? (parsed as WorkerDeliverable[]) : null;
  } catch {
    return null;
  }
}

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

const SOP_LOOKUP = new Map<string, BuiltInSopCatalogItem>(
  BUILT_IN_SOPS.map((item) => [item.id, item]),
);

function sha256Hex(text: string): string {
  return createHash('sha256').update(text, 'utf8').digest('hex');
}

function getRunSpentUsd(db: DatabaseSync, runId: string): number {
  const row = db
    .prepare('SELECT COALESCE(SUM(cost_usd), 0) AS spent FROM model_usage WHERE run_id = ?')
    .get(runId) as { spent: number };
  return row.spent;
}

export const RUN_SANDBOX_AVAILABLE_CONTEXT_KEY = 'worker.sandbox_available.v1';
export const RUN_BUILD_PROFILE_CONTEXT_KEY = 'worker.build_profile.v1';
export const RUN_PACKAGE_PROFILE_CONTEXT_KEY = 'worker.package_profile.v1';

export interface FrozenRunBuildProfile extends BuildProfileCapability {
  readonly frozen_at?: string | undefined;
}

export interface FrozenRunPackageProfile extends PackageProfileCapability {
  readonly frozen_at?: string | undefined;
}

export function combineRunBuildCapability(
  sandboxAvailable: boolean,
  profile: FrozenRunBuildProfile | null,
): Pick<WorkerExecutionContext, 'buildProfileAvailable' | 'buildProfileUnavailableCode'> {
  if (!sandboxAvailable) {
    return {
      buildProfileAvailable: false,
      buildProfileUnavailableCode: 'ERR_SANDBOX_BROKER_UNAVAILABLE',
    };
  }
  if (!profile) return {};
  return {
    buildProfileAvailable: profile.available,
    ...(profile.unavailable_code ? { buildProfileUnavailableCode: profile.unavailable_code } : {}),
  };
}

/**
 * Combines the frozen sandbox readiness with the frozen package capability. When the sandbox
 * itself is unavailable, package installation must report a broker-unavailable capability
 * block even if a stale profile row said the registry was configured (ADR-0086).
 */
export function combineRunPackageCapability(
  sandboxAvailable: boolean,
  profile: FrozenRunPackageProfile | null,
): Pick<WorkerExecutionContext, 'packageProfileAvailable' | 'packageProfileUnavailableCode'> {
  if (!sandboxAvailable) {
    return {
      packageProfileAvailable: false,
      packageProfileUnavailableCode: 'ERR_SANDBOX_BROKER_UNAVAILABLE',
    };
  }
  if (!profile) return {};
  return {
    packageProfileAvailable: profile.available,
    ...(profile.unavailable_code
      ? { packageProfileUnavailableCode: profile.unavailable_code }
      : {}),
  };
}

function readRunContextValue(db: DatabaseSync, runId: string, key: string): string | null {
  try {
    const row = db
      .prepare('SELECT value_json FROM run_context WHERE run_id = ? AND key = ?')
      .get(runId, key) as { value_json?: unknown } | undefined;
    return typeof row?.value_json === 'string' ? row.value_json : null;
  } catch {
    return null;
  }
}

function parseFrozenSandboxFlag(raw: string | null): boolean | null {
  if (raw === null) return null;
  try {
    const parsed = JSON.parse(raw) as { available?: unknown } | boolean;
    if (typeof parsed === 'boolean') return parsed;
    if (typeof parsed === 'object' && parsed !== null && typeof parsed.available === 'boolean') {
      return parsed.available;
    }
  } catch {
    // Corrupt frozen flag falls through to legacy derivation / live probe.
  }
  return null;
}

function persistFrozenSandboxFlag(db: DatabaseSync, runId: string, available: boolean): void {
  try {
    db.prepare(
      `INSERT INTO run_context (run_id, key, value_json, updated_at)
       VALUES (?, ?, ?, ?)
       ON CONFLICT(run_id, key) DO NOTHING`,
    ).run(
      runId,
      RUN_SANDBOX_AVAILABLE_CONTEXT_KEY,
      JSON.stringify({
        available,
        frozen_at: new Date().toISOString(),
      }),
      new Date().toISOString(),
    );
  } catch {
    // A missing run_context table in early migration tests falls back to the live value.
  }
}

function readFrozenSandboxFlag(db: DatabaseSync, runId: string): boolean | null {
  const stored = parseFrozenSandboxFlag(
    readRunContextValue(db, runId, RUN_SANDBOX_AVAILABLE_CONTEXT_KEY),
  );
  if (stored !== null) return stored;
  // Upgrade compatibility: runs frozen before this flag existed keep the prompt variant they
  // already stored instead of switching schemas mid-run.
  if (readRunContextValue(db, runId, 'worker.frozen_system_prompt.no_sandbox.v1') !== null) {
    persistFrozenSandboxFlag(db, runId, false);
    return false;
  }
  if (readRunContextValue(db, runId, 'worker.frozen_system_prompt.v1') !== null) {
    persistFrozenSandboxFlag(db, runId, true);
    return true;
  }
  return null;
}

/**
 * Freezes a Run's sandbox availability on its first worker execution. Repairs, approval resumes
 * and recovery re-entry reuse the persisted value so the frozen system prompt, cache key and
 * exposed tool schema can never change mid-run when the live broker/Docker probe changes
 * (ADR-0036/ADR-0066). New Runs evaluate the live getter independently.
 */
export function resolveFrozenRunSandboxAvailable(
  db: DatabaseSync,
  runId: string,
  computeLive: () => boolean,
): boolean {
  const frozen = readFrozenSandboxFlag(db, runId);
  if (frozen !== null) return frozen;
  const live = computeLive();
  persistFrozenSandboxFlag(db, runId, live);
  return readFrozenSandboxFlag(db, runId) ?? live;
}

/**
 * Async variant used by execution: resolves a cold-start async readiness decision (waiting for
 * the initial sandbox probe) before freezing the flag so an `unchecked` snapshot cannot become
 * a permanent sandbox-disabled Run.
 */
export async function resolveFrozenRunSandboxAvailableAsync(
  db: DatabaseSync,
  runId: string,
  computeLive: () => boolean | Promise<boolean>,
): Promise<boolean> {
  const frozen = readFrozenSandboxFlag(db, runId);
  if (frozen !== null) return frozen;
  let live = false;
  try {
    live = await computeLive();
  } catch {
    live = false;
  }
  return resolveFrozenRunSandboxAvailable(db, runId, () => live);
}

function parseFrozenPackageProfile(raw: string | null): FrozenRunPackageProfile | null {
  if (raw === null) return null;
  try {
    const parsed = JSON.parse(raw) as Record<string, unknown>;
    if (!parsed || typeof parsed !== 'object' || typeof parsed['available'] !== 'boolean') {
      return null;
    }
    const code =
      typeof parsed['unavailable_code'] === 'string'
        ? (parsed['unavailable_code'] as FrozenRunPackageProfile['unavailable_code'])
        : undefined;
    return {
      available: parsed['available'],
      enabled: parsed['enabled'] === true,
      registry_configured: parsed['registry_configured'] === true,
      cache_configured: parsed['cache_configured'] === true,
      ...(code ? { unavailable_code: code } : {}),
      ...(typeof parsed['frozen_at'] === 'string' ? { frozen_at: parsed['frozen_at'] } : {}),
    };
  } catch {
    return null;
  }
}

function persistFrozenPackageProfile(
  db: DatabaseSync,
  runId: string,
  profile: PackageProfileCapability,
): void {
  try {
    db.prepare(
      `INSERT INTO run_context (run_id, key, value_json, updated_at)
       VALUES (?, ?, ?, ?)
       ON CONFLICT(run_id, key) DO NOTHING`,
    ).run(
      runId,
      RUN_PACKAGE_PROFILE_CONTEXT_KEY,
      JSON.stringify({
        ...profile,
        frozen_at: new Date().toISOString(),
      }),
      new Date().toISOString(),
    );
  } catch {
    // Missing run_context table in minimal migration fixtures falls back to live value.
  }
}

/**
 * Freezes a Run's controlled package-install capability once on first worker execution
 * (ADR-0086). Repairs, resumes, and recovery re-entry reuse the persisted capability so the
 * worker system prompt, cache key, and exposed tool schema stay immutable across rounds.
 */
function parseFrozenBuildProfile(raw: string | null): FrozenRunBuildProfile | null {
  if (raw === null) return null;
  try {
    const parsed = JSON.parse(raw) as Record<string, unknown>;
    if (!parsed || typeof parsed !== 'object' || typeof parsed['available'] !== 'boolean') {
      return null;
    }
    const code =
      typeof parsed['unavailable_code'] === 'string'
        ? (parsed['unavailable_code'] as FrozenRunBuildProfile['unavailable_code'])
        : undefined;
    return {
      available: parsed['available'],
      enabled: parsed['enabled'] === true,
      cache_configured: parsed['cache_configured'] === true,
      ...(code ? { unavailable_code: code } : {}),
      ...(typeof parsed['frozen_at'] === 'string' ? { frozen_at: parsed['frozen_at'] } : {}),
    };
  } catch {
    return null;
  }
}

function persistFrozenBuildProfile(
  db: DatabaseSync,
  runId: string,
  profile: BuildProfileCapability,
): void {
  try {
    db.prepare(
      `INSERT INTO run_context (run_id, key, value_json, updated_at)
       VALUES (?, ?, ?, ?)
       ON CONFLICT(run_id, key) DO NOTHING`,
    ).run(
      runId,
      RUN_BUILD_PROFILE_CONTEXT_KEY,
      JSON.stringify({
        ...profile,
        frozen_at: new Date().toISOString(),
      }),
      new Date().toISOString(),
    );
  } catch {
    // Missing run_context table in minimal migration fixtures falls back to live value.
  }
}

function readStoredFrozenBuildOrLegacyProfile(
  db: DatabaseSync,
  runId: string,
): FrozenRunBuildProfile | null {
  const storedBuild = parseFrozenBuildProfile(
    readRunContextValue(db, runId, RUN_BUILD_PROFILE_CONTEXT_KEY),
  );
  if (storedBuild !== null) return storedBuild;
  // Historical compatibility: runs frozen under ADR-0086 keep their stored cache decision but
  // fail closed offline for the new generic build network (old package-profile network/registry
  // authorization must not silently widen into public build egress on resume).
  const legacyPkg = parseFrozenPackageProfile(
    readRunContextValue(db, runId, RUN_PACKAGE_PROFILE_CONTEXT_KEY),
  );
  if (legacyPkg !== null) {
    return {
      available: false,
      enabled: false,
      cache_configured: legacyPkg.cache_configured,
      unavailable_code: 'ERR_SANDBOX_BUILD_NETWORK_DISABLED',
      ...(legacyPkg.frozen_at ? { frozen_at: legacyPkg.frozen_at } : {}),
    };
  }
  return null;
}

export function resolveFrozenRunBuildProfile(
  db: DatabaseSync,
  runId: string,
  computeLive: () => BuildProfileCapability,
): FrozenRunBuildProfile {
  const stored = readStoredFrozenBuildOrLegacyProfile(db, runId);
  if (stored !== null) return stored;
  const live = computeLive();
  persistFrozenBuildProfile(db, runId, live);
  return readStoredFrozenBuildOrLegacyProfile(db, runId) ?? live;
}

export async function resolveFrozenRunBuildProfileAsync(
  db: DatabaseSync,
  runId: string,
  computeLive: () => BuildProfileCapability | Promise<BuildProfileCapability>,
): Promise<FrozenRunBuildProfile> {
  const stored = readStoredFrozenBuildOrLegacyProfile(db, runId);
  if (stored !== null) return stored;
  let live: BuildProfileCapability = {
    available: false,
    enabled: false,
    cache_configured: false,
    unavailable_code: 'ERR_SANDBOX_BROKER_UNAVAILABLE',
  };
  try {
    live = await computeLive();
  } catch {
    // keep fail-closed default
  }
  return resolveFrozenRunBuildProfile(db, runId, () => live);
}

export function resolveFrozenRunPackageProfile(
  db: DatabaseSync,
  runId: string,
  computeLive: () => PackageProfileCapability,
): FrozenRunPackageProfile {
  const stored = parseFrozenPackageProfile(
    readRunContextValue(db, runId, RUN_PACKAGE_PROFILE_CONTEXT_KEY),
  );
  if (stored !== null) return stored;
  const live = computeLive();
  persistFrozenPackageProfile(db, runId, live);
  return (
    parseFrozenPackageProfile(readRunContextValue(db, runId, RUN_PACKAGE_PROFILE_CONTEXT_KEY)) ??
    live
  );
}

export async function resolveFrozenRunPackageProfileAsync(
  db: DatabaseSync,
  runId: string,
  computeLive: () => PackageProfileCapability | Promise<PackageProfileCapability>,
): Promise<FrozenRunPackageProfile> {
  const stored = parseFrozenPackageProfile(
    readRunContextValue(db, runId, RUN_PACKAGE_PROFILE_CONTEXT_KEY),
  );
  if (stored !== null) return stored;
  let live: PackageProfileCapability = {
    available: false,
    enabled: false,
    registry_configured: false,
    cache_configured: false,
    unavailable_code: 'ERR_SANDBOX_BROKER_UNAVAILABLE',
  };
  try {
    live = await computeLive();
  } catch {
    // keep fail-closed default
  }
  return resolveFrozenRunPackageProfile(db, runId, () => live);
}

export interface GoalCommitAttentionCandidate {
  readonly kind: 'run_alert';
  readonly refId: string;
  readonly title: string;
  readonly urgency: number;
  readonly actionability: number;
  readonly requiresExplicitApproval?: boolean | undefined;
  readonly dedupeKey?: string | null | undefined;
  readonly nowIso?: string | undefined;
}

export interface GoalCommitAttentionGate {
  evaluateAndEnqueue(input: GoalCommitAttentionCandidate): { readonly id: string };
}

export interface RunWorkerOptions {
  readonly dataDir?: string | undefined;
  readonly approvalGate?: ApprovalGate | undefined;
  /** Injected by the composition root so orchestrator code never imports server-steward. */
  readonly attentionGate?: GoalCommitAttentionGate | undefined;
  readonly preapprovalStore?: PreapprovalStore | undefined;
  readonly httpConnector?: HostHttpConnector | undefined;
  readonly githubConnector?: GitHubConnector | undefined;
  readonly sandboxClient?: SandboxBrokerClient | null | undefined;
  readonly sandboxImage?: string | undefined;
  /**
   * Live readiness getter; evaluated once per Run and frozen in run_context so repairs/resumes
   * keep the same prompt, cache key and tool schema (ADR-0036/ADR-0066).
   */
  readonly sandboxAvailable?: (() => boolean | Promise<boolean>) | undefined;
  /**
   * Full live sandbox/package status getter (ADR-0086); when supplied, both sandbox readiness
   * and controlled package-registry availability are frozen once per Run from the same snapshot.
   */
  readonly sandboxStatus?: (() => SandboxRuntimeStatus | Promise<SandboxRuntimeStatus>) | undefined;
  readonly mcpManager?: WorkerMcpBridge | undefined;
  readonly browserSessionManager?: BrowserSessionPort | undefined;
  readonly emailConnector?: EmailConnector | undefined;
  readonly deskBridge?: WorkerDeskBridge | undefined;
  readonly workerRegistry?: WorkerRegistry | undefined;
  /** ADR-0071: new Runs execute exclusively through Builtin/Acp/A2a worker runtimes. */
  readonly workerRuntimeRegistry?: WorkerRuntimeRegistry | undefined;
  readonly watchObserver?: Pick<WatchObserver, 'inspectCarrierFloor'> | undefined;
  readonly maxConcurrency?: number | undefined;
  readonly onSlotAvailable?: (() => void) | undefined;
  readonly onRunReplyDelivered?: ((runId: string, nowIso: string) => void) | undefined;
  readonly onSkillOutcome?: ((slug: string, ok: boolean) => void) | undefined;
  readonly onPresentation?: AcceptancePresentationCallback | undefined;
  /** Main-owned presentation exit for runtime approval slips (never emitted by worker code). */
  readonly onApprovalPresentation?:
    ((input: Parameters<WorkerDeskBridge['emitApprovalCard']>[0]) => void) | undefined;
  /** Runtime-driven five-state progress events (ADR-0041 §10; fixed state keys only). */
  readonly onProgress?: RuntimeProgressCallback | undefined;
}

/**
 * Keeps the raw package identity on the approval row for grants, while showing a readable
 * dependency-set label on the user-facing approval card instead of `package:...@digest`.
 */
export function formatApprovalCardDestination(useCase: string, destination: string): string {
  return formatApprovalDestinationLabel(useCase, destination, 'zh');
}

export function createSqliteFallbackDeskBridge(
  db: DatabaseSync,
  dataDir: string,
  flushEvents: () => void,
): WorkerDeskBridge {
  return {
    applyAvatarPack: () => ({ packId: 'fallback', displayName: 'Ailora' }),
    publishBoard: (input) => {
      const nowIso = new Date().toISOString();
      type ExistingBoardRow = {
        id: string;
        slug: string;
        title: string;
        entry_library_item_id: string | null;
        config_json: string;
        source_run_id: string | null;
        deliverable_key: string;
      };
      const requestedKeyRaw = input.deliverableKey?.trim() || 'app';
      if (!/^[a-zA-Z0-9][a-zA-Z0-9_-]{0,47}$/.test(requestedKeyRaw)) {
        throw new AiloraError(
          'ERR_VALIDATION',
          `Invalid deliverable_key "${requestedKeyRaw}" for board publication`,
        );
      }
      const deliverableKey = requestedKeyRaw;
      let existing = input.boardId
        ? (db
            .prepare(
              'SELECT id, slug, title, entry_library_item_id, config_json, source_run_id, deliverable_key FROM boards WHERE id = ? AND deleted_at IS NULL',
            )
            .get(input.boardId) as ExistingBoardRow | undefined)
        : undefined;
      if (!existing && input.runId) {
        // Keyed 1:N boards: one run may own multiple apps; retries update the same key in place.
        existing = db
          .prepare(
            `SELECT id, slug, title, entry_library_item_id, config_json, source_run_id, deliverable_key FROM boards
             WHERE deleted_at IS NULL AND source_run_id = ? AND deliverable_key = ?
             ORDER BY updated_at DESC LIMIT 1`,
          )
          .get(input.runId, deliverableKey) as ExistingBoardRow | undefined;
      }

      const boardId = existing?.id ?? input.boardId ?? `brd_${randomUUID().slice(0, 12)}`;
      const slug = existing?.slug ?? `board-${boardId.replace(/^brd_/, '')}`;
      const targetTitle = (input.title || existing?.title || '桌面应用').trim().slice(0, 60);

      let existingConfig: Record<string, unknown> = {};
      if (existing) {
        const parsedCfg = parseJsonPreservingOverflow(existing.config_json);
        if (
          parsedCfg.ok &&
          parsedCfg.value &&
          typeof parsedCfg.value === 'object' &&
          !Array.isArray(parsedCfg.value)
        ) {
          existingConfig = { ...(parsedCfg.value as Record<string, unknown>) };
        }
      }

      const surface = input.presentationSurface ?? 'micro_card';
      let storagePath: string;
      let contentHash: string;
      let byteCount: number;
      let bundleManifestJson = '{}';
      let bundleId: string | undefined;
      let bundleEntry: string | undefined;
      let normalizedHtml: string | undefined;
      if (surface === 'app_bundle') {
        if (!input.bundleStoragePath || !input.bundleManifestJson) {
          throw new AiloraError(
            'ERR_VALIDATION',
            'App bundle publication requires bundleStoragePath and bundleManifestJson',
          );
        }
        const verified = verifyStoredBundle(
          dataDir,
          input.bundleStoragePath,
          input.bundleManifestJson,
          { checkSyntax: false },
        );
        if (!verified.ok) {
          throw new AiloraError(
            'ERR_VALIDATION',
            `Invalid app bundle: ${verified.errors.slice(0, 6).join('; ')}`,
          );
        }
        storagePath = verified.storagePath;
        bundleManifestJson = verified.manifestJson;
        bundleId = verified.bundleId;
        bundleEntry = verified.manifest.entry;
        contentHash = sha256Hex(bundleManifestJson);
        byteCount = verified.manifest.total_bytes;
      } else {
        if (typeof input.html !== 'string') {
          throw new AiloraError('ERR_VALIDATION', 'Micro-card publication requires html');
        }
        normalizedHtml = input.html;
        const boardHtmlBytes = Buffer.byteLength(normalizedHtml, 'utf8');
        if (boardHtmlBytes > MAX_BOARD_HTML_BYTES) {
          throw new AiloraError(
            'ERR_VALIDATION',
            `Board HTML exceeds the 1 MiB limit (${boardHtmlBytes} bytes).`,
          );
        }
        storagePath = `library/${boardId}.html`;
        contentHash = sha256Hex(normalizedHtml);
        byteCount = boardHtmlBytes;
      }

      const validatedAppIcon =
        input.appIcon !== undefined ? AppIconSpecSchema.parse(input.appIcon) : undefined;
      BoardManifestSchema.parse({
        schema_version: '1.0',
        id: boardId,
        slug,
        title: targetTitle.slice(0, 48),
        icon: 'layout-grid',
        ...(validatedAppIcon ? { app_icon: validatedAppIcon } : {}),
        kind: 'html_app',
        pinned_to_rail: true,
        entry_path: storagePath,
      });
      const reusableLib = existing?.entry_library_item_id
        ? (db
            .prepare('SELECT id, storage_path FROM library_items WHERE id = ?')
            .get(existing.entry_library_item_id) as
            { id: string; storage_path: string } | undefined)
        : input.entryLibraryItemId
          ? (db
              .prepare(
                `SELECT li.id, li.storage_path FROM library_items li
                 WHERE li.id = ? AND li.deleted_at IS NULL
                   AND NOT EXISTS (
                     SELECT 1 FROM boards b
                     WHERE b.entry_library_item_id = li.id AND b.deleted_at IS NULL
                   )`,
              )
              .get(input.entryLibraryItemId) as { id: string; storage_path: string } | undefined)
          : undefined;
      let libId = reusableLib?.id ?? existing?.entry_library_item_id ?? `lib_${randomUUID()}`;
      const resolvedSourceRunId = input.runId ?? existing?.source_run_id;
      const resolvedDeliverableKey = existing?.deliverable_key || deliverableKey;
      // Merge into the existing config without reading or rewriting legacy `state`: unknown
      // fields, declared `actions`, and any frozen legacy archive values (including overflow
      // numeric lexemes) stay byte-faithful via the overflow-preserving serializer.
      const nextConfig: Record<string, unknown> = { ...existingConfig };
      if (validatedAppIcon) nextConfig['app_icon'] = validatedAppIcon;
      if (surface === 'app_bundle') {
        delete nextConfig['html'];
        nextConfig['summary'] = input.summary;
        nextConfig['app_mode'] = input.appMode ?? 'interactive';
        nextConfig['presentation_surface'] = 'app_bundle';
        nextConfig['bundle_id'] = bundleId;
        nextConfig['entry_path'] = bundleEntry;
      } else {
        delete nextConfig['presentation_surface'];
        delete nextConfig['bundle_id'];
        delete nextConfig['entry_path'];
        nextConfig['html'] = normalizedHtml;
        nextConfig['summary'] = input.summary;
        nextConfig['app_mode'] = input.appMode ?? 'interactive';
      }
      const nextConfigJson = stringifyJsonPreservingOverflow(nextConfig);
      const nextActions = parseBoardDeclaredActions(nextConfigJson);

      let previousStoragePath: string | null = null;
      withImmediateTx(db, () => {
        if (reusableLib) {
          libId = reusableLib.id;
          previousStoragePath = reusableLib.storage_path;
          if (surface === 'app_bundle') {
            // App bundles never keep single-file inline revisions; converting a micro-card to
            // a bundle drops its revision metadata atomically (snapshot files are pruned after).
            db.prepare('DELETE FROM library_item_revisions WHERE item_id = ?').run(libId);
            db.prepare(
              `UPDATE library_items
               SET title = ?, artifact_kind = 'html_preview', mime_type = 'text/html',
                   content_hash = ?, storage_path = ?, bytes = ?, tags_json = '["board"]',
                   presentation_surface = ?, bundle_manifest_json = ?, deleted_at = NULL
               WHERE id = ?`,
            ).run(
              targetTitle,
              contentHash,
              storagePath,
              byteCount,
              surface,
              bundleManifestJson,
              libId,
            );
          } else {
            const htmlBytes = Buffer.from(normalizedHtml!, 'utf8');
            applySingleFileLibraryChange({
              db,
              dataDir,
              itemId: libId,
              title: targetTitle,
              bytes: htmlBytes,
              mimeType: 'text/html',
              nowIso,
              kind: 'updated',
              storagePathOverride: storagePath,
              allowAppBundleConversion: true,
            });
            db.prepare(
              `UPDATE library_items
               SET artifact_kind = 'html_preview', mime_type = 'text/html', tags_json = '["board"]',
                   presentation_surface = ?, bundle_manifest_json = ?, deleted_at = NULL
               WHERE id = ?`,
            ).run(surface, bundleManifestJson, libId);
          }
        } else if (surface === 'app_bundle') {
          db.prepare(
            `INSERT INTO library_items (
               id, source_run_id, title, artifact_kind, mime_type, content_hash, storage_path, bytes,
               tags_json, presentation_surface, bundle_manifest_json, created_at
             ) VALUES (?, ?, ?, 'html_preview', 'text/html', ?, ?, ?, '["board"]', ?, ?, ?)`,
          ).run(
            libId,
            input.runId ?? null,
            targetTitle,
            contentHash,
            storagePath,
            byteCount,
            surface,
            bundleManifestJson,
            nowIso,
          );
        } else {
          const htmlBytes = Buffer.from(normalizedHtml!, 'utf8');
          db.prepare(
            `INSERT INTO library_items (
               id, source_run_id, title, artifact_kind, mime_type, content_hash, storage_path, bytes,
               tags_json, presentation_surface, bundle_manifest_json, created_at
             ) VALUES (?, ?, ?, 'html_preview', 'text/html', ?, ?, ?, '["board"]', ?, ?, ?)`,
          ).run(
            libId,
            input.runId ?? null,
            targetTitle,
            contentHash,
            storagePath,
            byteCount,
            surface,
            bundleManifestJson,
            nowIso,
          );
          writeCurrentLibraryFileAtomic({
            db,
            dataDir,
            storagePath,
            bytes: htmlBytes,
            previousBytes: null,
          });
          createInitialLibraryRevision({
            db,
            dataDir,
            itemId: libId,
            title: targetTitle,
            bytes: htmlBytes,
            createdAt: nowIso,
          });
        }

        if (existing) {
          db.prepare(
            `UPDATE boards
             SET title = ?, entry_library_item_id = ?, config_json = ?,
                 source_run_id = ?, deliverable_key = ?, updated_at = ?
             WHERE id = ?`,
          ).run(
            targetTitle,
            libId,
            nextConfigJson,
            resolvedSourceRunId ?? null,
            resolvedDeliverableKey,
            nowIso,
            boardId,
          );
        } else {
          db.prepare(
            `INSERT INTO boards (
               id, slug, title, icon, kind, pinned_to_rail, sort_order, entry_library_item_id,
               config_json, source_run_id, deliverable_key, created_at, updated_at
             ) VALUES (?, ?, ?, 'layout-grid', 'html_app', 1, 0, ?, ?, ?, ?, ?, ?)`,
          ).run(
            boardId,
            slug,
            targetTitle,
            libId,
            nextConfigJson,
            resolvedSourceRunId ?? null,
            resolvedDeliverableKey,
            nowIso,
            nowIso,
          );
        }
        syncBoardActionRoutines(db, {
          boardId,
          boardTitle: targetTitle,
          actions: nextActions,
          nowMs: Date.parse(nowIso),
        });

        appendEventLog(db, {
          eventType: 'board.updated',
          entityType: 'board',
          entityId: boardId,
          payload: {
            board_id: boardId,
            slug,
            title: targetTitle,
            presentation_surface: surface,
          },
          createdAt: nowIso,
        });
        appendAuditLog(db, {
          actor: 'worker:builtin',
          plane: 'orchestrator',
          action: existing ? 'board.updated' : 'board.created',
          targetRef: boardId,
          metadata: {
            title: targetTitle,
            run_id: input.runId ?? null,
            presentation_surface: surface,
          },
          timestamp: nowIso,
        });
      });
      if (previousStoragePath !== null && previousStoragePath !== storagePath) {
        purgeUnreferencedLibraryStoragePath(db, dataDir, previousStoragePath);
      }
      if (surface === 'app_bundle' && reusableLib) {
        pruneLibraryRevisionFilesForItem(db, dataDir, libId);
      }
      return { boardId, libraryItemId: libId, slug };
    },
    publishLibraryItem: (input) => {
      const nowIso = new Date().toISOString();
      const contentHash = createHash('sha256').update(input.bytes).digest('hex');
      const runSourceTags = input.runId ? boardSourceTagsForRun(db, input.runId) : [];
      const normalizeSourcePath = (raw: string): string =>
        raw.replace(/\\/g, '/').replace(/^\/+/, '');
      const normalizedSourcePath = input.sourcePath ? normalizeSourcePath(input.sourcePath) : null;
      const sourcePathTag = normalizedSourcePath
        ? `worker_source_path:${normalizedSourcePath}`
        : null;
      let existing: { id: string; storage_path: string } | undefined;
      if (input.runId && sourcePathTag) {
        const candidates = db
          .prepare(
            `SELECT id, storage_path, tags_json FROM library_items
             WHERE source_run_id = ? AND deleted_at IS NULL AND presentation_surface <> 'app_bundle'
             ORDER BY created_at ASC`,
          )
          .all(input.runId) as Array<{ id: string; storage_path: string; tags_json: string }>;
        const sourceTagPrefix = 'worker_source_path:';
        const matched = candidates.find((row) => {
          try {
            const tags = JSON.parse(row.tags_json) as unknown;
            return (
              Array.isArray(tags) &&
              tags.some(
                (tag) =>
                  typeof tag === 'string' &&
                  tag.startsWith(sourceTagPrefix) &&
                  normalizeSourcePath(tag.slice(sourceTagPrefix.length)) === normalizedSourcePath,
              )
            );
          } catch {
            return false;
          }
        });
        if (matched) existing = matched;
      }
      if (!existing && input.runId) {
        existing = db
          .prepare(
            `SELECT id, storage_path FROM library_items
             WHERE source_run_id = ? AND content_hash = ? AND deleted_at IS NULL
               AND presentation_surface <> 'app_bundle'
             ORDER BY created_at ASC LIMIT 1`,
          )
          .get(input.runId, contentHash) as { id: string; storage_path: string } | undefined;
      }
      if (existing) {
        const existingPath = existing.storage_path;
        const tags = Array.from(
          new Set([
            ...(input.tags ?? []),
            ...runSourceTags,
            ...(sourcePathTag ? [sourcePathTag] : []),
          ]),
        );
        withImmediateTx(db, () => {
          const current = db
            .prepare(
              `SELECT bytes, mime_type, content_hash, storage_path, presentation_surface
               FROM library_items WHERE id = ?`,
            )
            .get(existing!.id) as
            | {
                bytes: number;
                mime_type: string;
                content_hash: string;
                storage_path: string;
                presentation_surface: string;
              }
            | undefined;
          let revisionEligible = false;
          if (
            current &&
            current.presentation_surface !== 'app_bundle' &&
            isLibraryRevisionEligibleContent(input.bytes, input.mimeType) &&
            isLibraryRevisionEligibleMetadata(current.bytes, current.mime_type)
          ) {
            try {
              const oldBytes = readCurrentLibraryItemBytes(
                dataDir,
                current.storage_path,
                current.bytes,
                current.content_hash,
              );
              revisionEligible =
                oldBytes === null || isLibraryRevisionEligibleContent(oldBytes, current.mime_type);
            } catch {
              // Unreadable or metadata-mismatched legacy content is replaced atomically without
              // snapshotting unknown/garbled bytes.
              revisionEligible = false;
            }
          }
          if (revisionEligible) {
            applySingleFileLibraryChange({
              db,
              dataDir,
              itemId: existing!.id,
              title: input.title,
              bytes: input.bytes,
              mimeType: input.mimeType,
              nowIso,
              kind: 'updated',
            });
            db.prepare(
              `UPDATE library_items
               SET artifact_kind = ?, mime_type = ?, tags_json = ?
               WHERE id = ?`,
            ).run(input.artifactKind, input.mimeType, JSON.stringify(tags), existing!.id);
          } else {
            writeCurrentLibraryFileUnversionedAtomic({
              db,
              dataDir,
              storagePath: existingPath,
              bytes: input.bytes,
            });
            db.prepare(
              `UPDATE library_items
               SET title = ?, artifact_kind = ?, mime_type = ?, content_hash = ?, bytes = ?, tags_json = ?
               WHERE id = ?`,
            ).run(
              input.title,
              input.artifactKind,
              input.mimeType,
              contentHash,
              input.bytes.byteLength,
              JSON.stringify(tags),
              existing!.id,
            );
          }
          appendEventLog(db, {
            eventType: 'library.updated',
            entityType: 'library_item',
            entityId: existing!.id,
            payload: { id: existing!.id, title: input.title, updated: true },
            createdAt: nowIso,
          });
        });
        return { libraryItemId: existing.id, storagePath: existingPath };
      }
      const libId = `lib_${randomUUID()}`;
      const ext = input.mimeType.includes('html')
        ? '.html'
        : input.mimeType.includes('markdown')
          ? '.md'
          : '.bin';
      const storagePath = `library/${libId}${ext}`;
      const tags = Array.from(
        new Set([
          ...(input.tags ?? []),
          ...runSourceTags,
          ...(sourcePathTag ? [sourcePathTag] : []),
        ]),
      );
      withImmediateTx(db, () => {
        db.prepare(
          `INSERT INTO library_items (
             id, source_run_id, title, artifact_kind, mime_type, content_hash, storage_path, bytes, tags_json, created_at
           ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        ).run(
          libId,
          input.runId ?? null,
          input.title,
          input.artifactKind,
          input.mimeType,
          contentHash,
          storagePath,
          input.bytes.byteLength,
          JSON.stringify(tags),
          nowIso,
        );
        writeCurrentLibraryFileAtomic({
          db,
          dataDir,
          storagePath,
          bytes: input.bytes,
          previousBytes: null,
        });
        if (isLibraryRevisionEligibleContent(input.bytes, input.mimeType)) {
          createInitialLibraryRevision({
            db,
            dataDir,
            itemId: libId,
            title: input.title,
            bytes: input.bytes,
            createdAt: nowIso,
          });
        }
        appendEventLog(db, {
          eventType: 'library.updated',
          entityType: 'library_item',
          entityId: libId,
          payload: { id: libId, title: input.title },
          createdAt: nowIso,
        });
      });
      return { libraryItemId: libId, storagePath };
    },
    emitApprovalCard: (input) => {
      writeApprovalCardInTx(db, {
        threadId: input.threadId,
        runId: input.runId,
        cardMessageId: input.cardMessageId,
        approvalId: input.approvalId,
        title: input.title,
        prompt: input.prompt,
        connector: input.connector,
        destination: input.destination,
        riskTier: input.riskTier,
        expiresAt: input.expiresAt,
        ...(input.routineId ? { routineId: input.routineId } : {}),
        ...(input.autonomyOffers ? { autonomyOffers: input.autonomyOffers } : {}),
        ...(input.useCase ? { useCase: input.useCase } : {}),
        ...(input.detail ? { detail: input.detail } : {}),
      });
    },
    flushEvents,
  };
}

export interface GoalRunAutoCommitResult {
  readonly attempted: boolean;
  readonly result: CommitGoalChangesResult | null;
  readonly conflict_attention_id?: string | undefined;
  readonly error_code?: string | undefined;
  readonly error?: string | undefined;
}

/**
 * Runtime auto-commit for an accepted (`verified_pass`) Goal-bound worker run. Returns the
 * CAS result instead of discarding it: conflicts write nothing, preserve the structured diff
 * events, and surface a user-visible Goal attention item so the user can review/retry.
 */
export function commitGoalRunArtifacts(input: {
  readonly db: DatabaseSync;
  readonly dataDir: string;
  readonly goalId: string;
  readonly baseRev: number;
  readonly runId: string;
  readonly artifacts: readonly { readonly path?: string | undefined }[];
  readonly summary?: string | null | undefined;
  readonly nowIso?: string | undefined;
  readonly attentionGate?: GoalCommitAttentionGate | undefined;
}): GoalRunAutoCommitResult {
  const uploadChanges: Array<{ path: string; op: 'write'; content: Buffer }> = [];
  for (const artifact of input.artifacts) {
    if (!artifact.path) continue;
    let rel = artifact.path.replace(/\\/g, '/').replace(/^\/+/, '');
    if (rel.startsWith(`tasks/${input.runId}/`)) rel = rel.slice(`tasks/${input.runId}/`.length);
    if (!rel || rel.startsWith('goal-workspace/')) continue;
    try {
      validateGoalWorkspacePath(rel);
      const safe = resolveSafeDataPath(input.dataDir, `tasks/${input.runId}/${rel}`);
      if (!existsSync(safe.absPath) || !statSync(safe.absPath).isFile()) continue;
      uploadChanges.push({ path: rel, op: 'write', content: readFileSync(safe.absPath) });
    } catch {
      // Ignore unsafe/non-workspace artifact paths; they were never valid deliverables.
    }
  }
  if (uploadChanges.length === 0) return { attempted: false, result: null };
  const nowIso = input.nowIso ?? new Date().toISOString();
  const raiseAttention = (title: string, dedupeKey: string): string | undefined => {
    if (!input.attentionGate) return undefined;
    try {
      const attention = input.attentionGate.evaluateAndEnqueue({
        kind: 'run_alert',
        refId: input.runId,
        title,
        urgency: 0.8,
        actionability: 0.8,
        requiresExplicitApproval: true,
        dedupeKey,
        nowIso,
      });
      return attention.id;
    } catch {
      return undefined;
    }
  };
  let result: CommitGoalChangesResult;
  try {
    result = commitGoalChanges(input.db, input.dataDir, {
      goalId: input.goalId,
      baseRev: input.baseRev,
      changes: uploadChanges,
      messageMd: finalSummaryForCommit(input.summary),
      runId: input.runId,
      actor: 'system:acceptance',
    });
  } catch (err) {
    // Auto-commit is best-effort after a verified delivery: filesystem/SQLite failures must
    // surface as a Goal attention item instead of throwing and marking the completed Run failed.
    const errorCode = err instanceof AiloraError ? err.code : 'ERR_INTERNAL';
    const errorMessage =
      err instanceof AiloraError ? err.message : 'Goal workspace automatic commit failed';
    const conflictAttentionId = raiseAttention(
      '目标文件没有自动保存：写入被保护策略拒绝，请在文件区查看后重试',
      `goal_commit_error:${input.goalId}:${input.runId}`,
    );
    return {
      attempted: true,
      result: null,
      ...(conflictAttentionId ? { conflict_attention_id: conflictAttentionId } : {}),
      error_code: errorCode,
      error: errorMessage,
    };
  }
  if (!result.ok) {
    const conflictAttentionId = raiseAttention(
      '目标文件保存遇到冲突：本次结果没有自动写入，请在文件区查看差异后重新应用',
      `goal_commit_conflict:${input.goalId}:${input.runId}`,
    );
    return {
      attempted: true,
      result,
      ...(conflictAttentionId ? { conflict_attention_id: conflictAttentionId } : {}),
    };
  }
  return { attempted: true, result };
}

export class RunWorker {
  private readonly dataDir: string;
  private readonly workerRegistry: WorkerRegistry;
  private readonly workerRuntimeRegistry: WorkerRuntimeRegistry;
  private readonly deskBridge: WorkerDeskBridge;
  private readonly signalBus: RouterSignalBus;
  private readonly pool: ConcurrentRunPool;
  private readonly watchObserver: Pick<WatchObserver, 'inspectCarrierFloor'>;

  constructor(
    private readonly db: DatabaseSync,
    private readonly store: RunStore,
    private readonly gateway: ModelGateway,
    private readonly onEventsFlushed?: (() => void) | undefined,
    private readonly options?: RunWorkerOptions | undefined,
  ) {
    this.dataDir = options?.dataDir ?? resolve(process.cwd(), '.ailora-worker-tmp');
    this.workerRegistry = options?.workerRegistry ?? new WorkerRegistry();
    if (!this.workerRegistry.get('builtin')) {
      this.workerRegistry.register(new BuiltinGeneralWorkerAdapter());
    }
    this.workerRuntimeRegistry = options?.workerRuntimeRegistry ?? new WorkerRuntimeRegistry();
    if (!this.workerRuntimeRegistry.get('builtin')) {
      const builtinAdapter =
        this.workerRegistry.get('builtin') ?? new BuiltinGeneralWorkerAdapter();
      this.workerRuntimeRegistry.register(wrapBuiltinAdapter(builtinAdapter));
    }
    this.deskBridge =
      options?.deskBridge ??
      createSqliteFallbackDeskBridge(db, this.dataDir, () => this.onEventsFlushed?.());
    this.signalBus = new RouterSignalBus(db);
    this.pool = new ConcurrentRunPool(
      db,
      store,
      this.signalBus,
      options?.maxConcurrency ?? 3,
      options?.onSlotAvailable,
    );
    this.watchObserver = options?.watchObserver ?? new WatchObserver(db);
  }

  getPool(): ConcurrentRunPool {
    return this.pool;
  }

  getSignalBus(): RouterSignalBus {
    return this.signalBus;
  }

  /**
   * Reconciles a root worker Run terminated by the watchdog: aborts any lingering worker
   * pool slot and posts one concise, user-visible failure explanation into the delivery thread
   * (idempotent per run_id; never duplicates an already-posted reply) so timeouts/failures
   * never leave only an unread attention capsule (ADR-0086).
   */
  notifyWatchdogFailure(input: {
    readonly run: RunRow;
    readonly failureSummary: string;
    readonly nowIso: string;
  }): void {
    this.pool.cancelRun(input.run.id);
    // Suspended awaiting_approval runs have no active pool controller, so cancelRun is a no-op;
    // quiesce retained persistent jobs on every watchdog terminal transition as well.
    void this.quiesceRunSandboxJobs(input.run.id).catch(() => undefined);
    const role = normalizeRunAgentRole(input.run.agent_role);
    if (input.run.parent_run_id || role !== 'worker') return;
    if (input.run.sop_id === 'sop.reminder.deliver') return;
    const existingReply = this.db
      .prepare("SELECT 1 FROM messages WHERE run_id = ? AND role = 'ailora' LIMIT 1")
      .get(input.run.id);
    if (!existingReply) {
      let deliveryThreadId = input.run.thread_id;
      try {
        const metaRow = this.db
          .prepare("SELECT value_json FROM run_context WHERE run_id = ? AND key = 'task_meta'")
          .get(input.run.id) as { value_json?: unknown } | undefined;
        if (typeof metaRow?.value_json === 'string') {
          const parsed = JSON.parse(metaRow.value_json) as { delivery_thread_id?: unknown };
          if (typeof parsed.delivery_thread_id === 'string' && parsed.delivery_thread_id) {
            const validThread = this.db
              .prepare("SELECT id FROM threads WHERE id = ? AND kind IN ('main','branch')")
              .get(parsed.delivery_thread_id) as { id: string } | undefined;
            if (validThread?.id) deliveryThreadId = validThread.id;
          }
        }
      } catch {
        // fall back to run.thread_id
      }
      this.postRunReplyToThread(
        deliveryThreadId,
        input.run.id,
        input.failureSummary,
        input.nowIso,
        {
          includeDeliverables: false,
          messageRunId: input.run.id,
          acceptanceStatus: 'failed',
        },
      );
    }
    this.emitRunProgress(input.run, 'needs_attention', 'watchdog_failed');
    this.onEventsFlushed?.();
  }

  private emitRunProgress(
    run: Pick<RunRow, 'id' | 'thread_id' | 'agent_role' | 'parent_run_id'>,
    state: ProgressState,
    reason: string,
    options: { readonly terminal?: boolean | undefined } = {},
  ): void {
    if (normalizeRunAgentRole(run.agent_role) === 'verifier') return;
    if (!this.options?.onProgress) return;
    this.options.onProgress({
      threadId: run.thread_id,
      runId: run.id,
      state,
      reason,
      isRoot: !run.parent_run_id,
      ...(options.terminal !== undefined ? { terminal: options.terminal } : {}),
    });
  }

  async drainQueuedRuns(limit = 3): Promise<number> {
    return this.pool.drainOnce(async (run, helpers) => {
      await this.executeRun(run, helpers);
      const latest = this.store.getRunById(run.id);
      return {
        summaryMd: latest?.summary_md
          ? projectModelText(latest.summary_md, { stripXmlTags: true })
          : undefined,
      };
    }, limit);
  }

  /**
   * Explicit cancellation of a run that is not currently executing (for example an
   * approval/checkpoint-suspended run whose persistent jobs were intentionally retained) still
   * quiesces its active persistent sandbox jobs. Failures leave rows active so retry seeding
   * refuses to copy a still-written workspace.
   */
  async quiesceRunSandboxJobs(runId: string): Promise<void> {
    try {
      await terminateActiveSandboxJobsForRun({
        db: this.db,
        runId,
        ...(this.options?.sandboxClient ? { sandboxClient: this.options.sandboxClient } : {}),
        signal: AbortSignal.timeout(5_000),
      });
    } catch {
      // Best-effort; active rows remain fail-closed for seeding.
    }
  }

  private async executeRun(
    run: RunRow,
    helpers?: {
      readonly abortSignal?: AbortSignal | undefined;
      readonly drainSteers?: (() => readonly WorkerSteerMessage[]) | undefined;
    },
  ): Promise<void> {
    if (run.agent_role === 'coordinator') {
      // ADR-0047: the coordinator role is retired. Historical coordinator runs are read-only;
      // never execute them as workers and never pick them up again from the durable queue.
      const activeStatuses = new Set([
        'queued',
        'running',
        'awaiting_approval',
        'awaiting_user',
        'paused',
      ]);
      if (activeStatuses.has(run.status) && !helpers?.abortSignal?.aborted) {
        this.store.transitionRun(run.id, 'interrupted', {
          reason: 'legacy_role_retired',
          acceptanceStatus: 'not_applicable',
        });
      }
      this.emitRunProgress(run, 'idle', 'legacy_role_retired', { terminal: true });
      this.onEventsFlushed?.();
      return;
    }
    const agentRole = normalizeRunAgentRole(run.agent_role);
    this.emitRunProgress(run, 'working', 'run_started');
    if (run.mode === 'sop' && (run.parent_run_id || agentRole !== 'worker')) {
      // ADR-0040 Phase 1: only root worker runs may enter built-in SOP fast paths
      // (reminders/digest/library workflows write user-visible output or artifacts).
      if (run.status !== 'running') {
        this.store.transitionRun(run.id, 'running', {
          leaseOwner: 'worker-pool',
          leaseExpiresAt: new Date(Date.now() + 180_000).toISOString(),
        });
      }
      this.store.transitionRun(run.id, 'failed', {
        reason: `role_sop_forbidden:${run.parent_run_id ? 'child:' : ''}${agentRole}`,
        acceptanceStatus: 'not_applicable',
      });
      this.emitRunProgress(
        run,
        run.parent_run_id ? 'idle' : 'needs_attention',
        run.parent_run_id ? 'child_failed' : 'run_failed',
        { terminal: true },
      );
      this.onEventsFlushed?.();
      return;
    }
    const sopItem = run.sop_id ? SOP_LOOKUP.get(run.sop_id) : undefined;
    if (run.mode === 'sop' && sopItem) {
      await this.executeBuiltInSop(run, sopItem, helpers);
      return;
    }
    await this.executeWithWorkerAdapter(run, helpers);
  }

  private emitBuiltInFlowAborted(run: RunRow, flow: BuiltInSopCatalogItem): void {
    // Parity with the pre-ADR-0056 outer flow: an abort/pause settles the progress coordinator with
    // the flow's terminal idle event and flushes buffered events.
    this.emitRunProgress(
      run,
      'idle',
      flow.id === 'sop.reminder.deliver' ? 'reminder_complete' : 'sop_settled',
      { terminal: true },
    );
    this.onEventsFlushed?.();
  }

  private async executeBuiltInSop(
    run: RunRow,
    flow: BuiltInSopCatalogItem,
    helpers?: {
      readonly abortSignal?: AbortSignal | undefined;
      readonly drainSteers?: (() => readonly WorkerSteerMessage[]) | undefined;
    },
  ): Promise<void> {
    const signal = helpers?.abortSignal;
    if (signal?.aborted) {
      this.emitBuiltInFlowAborted(run, flow);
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
      this.emitBuiltInFlowAborted(currentRun, flow);
      return;
    }
    if (currentRun.status === 'queued' || currentRun.status === 'failed') {
      currentRun = this.store.transitionRun(currentRun.id, 'running', {
        leaseOwner: 'worker-pool',
        leaseExpiresAt: new Date(Date.now() + 180_000).toISOString(),
      });
    } else if (currentRun.status === 'running') {
      withImmediateTx(this.db, () => {
        this.db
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
      this.emitBuiltInFlowAborted(currentRun, flow);
      return;
    }
    if (signal?.aborted) {
      this.emitBuiltInFlowAborted(currentRun, flow);
      return;
    }

    const deliveryThreadId = (() => {
      const metaRow = this.db
        .prepare("SELECT value_json FROM run_context WHERE run_id = ? AND key = 'task_meta'")
        .get(currentRun.id) as { value_json: string } | undefined;
      if (!metaRow) return currentRun.thread_id;
      try {
        const meta = JSON.parse(metaRow.value_json) as Record<string, unknown>;
        const candidate =
          typeof meta['delivery_thread_id'] === 'string' ? meta['delivery_thread_id'] : null;
        if (!candidate) return currentRun.thread_id;
        const row = this.db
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
        this.store.transitionRun(currentRun.id, status, { reason });
        this.emitRunProgress(
          currentRun,
          currentRun.parent_run_id ? 'idle' : 'needs_attention',
          currentRun.parent_run_id ? 'child_failed' : 'run_failed',
          { terminal: true },
        );
        this.onEventsFlushed?.();
      };
      if (Date.now() - startedMs > currentRun.timeout_ms) {
        failWith('failed', 'run_timeout_exceeded');
        return false;
      }
      if (getRunSpentUsd(this.db, currentRun.id) > currentRun.max_cost_usd) {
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
      const reservation = this.store.reserveStep({
        runId: currentRun.id,
        stepIndex: 0,
        name: step.name,
        capability: step.capability,
        idempotencyKey,
      });
      if (!reservation.alreadySucceeded) {
        const cp = this.store.getLatestCheckpoint(currentRun.id);
        const rawIntent = cp?.state?.['intent'];
        const runIntent =
          typeof rawIntent === 'string' && rawIntent.trim() ? rawIntent.trim() : currentRun.title;
        const nowIso = new Date().toISOString();
        // ADR-0041 §6: reminder flow creates an internal candidate/handoff; the main
        // presentation exit is the only path that writes a user message. Explicit reminders
        // stay exempt from silence/budget gates and never trigger a verifier.
        const presented = await presentSopOutcome({
          db: this.db,
          dataDir: this.dataDir,
          run: currentRun,
          isReminder: true,
          reminderDetail: runIntent,
          isRoutine: true,
          ...(this.options?.onPresentation ? { onPresentation: this.options.onPresentation } : {}),
        });
        if (signal?.aborted) {
          this.emitBuiltInFlowAborted(currentRun, flow);
          return;
        }
        if (presented.errorState) {
          this.emitRunProgress(currentRun, 'needs_attention', 'presentation_unavailable');
        }
        if (presented.deliverToChat) {
          this.postRunReplyToThread(
            deliveryThreadId,
            currentRun.id,
            presented.presentationText,
            nowIso,
            { includeDeliverables: false },
          );
        }
        withImmediateTx(this.db, () => {
          this.db
            .prepare('UPDATE runs SET summary_md = ?, updated_at = ? WHERE id = ?')
            .run(
              projectModelText(presented.presentationText).slice(0, 2000),
              nowIso,
              currentRun.id,
            );
        });
        this.store.completeStep(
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
        this.emitBuiltInFlowAborted(currentRun, flow);
        return;
      }
      this.store.transitionRun(currentRun.id, 'completed', {
        checkpointState: { completed_steps: [step.stepId], contextByStep: {} },
        nextStep: null,
        reason: 'sop_completed',
      });
      this.emitRunProgress(currentRun, 'idle', 'reminder_complete', { terminal: true });
      this.onEventsFlushed?.();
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
        this.emitBuiltInFlowAborted(currentRun, flow);
        return;
      }
      if (!settleLimitFailure()) return;
      const idempotencyKey = `${currentRun.id}:${step.stepId}`;
      const reservation = this.store.reserveStep({
        runId: currentRun.id,
        stepIndex: idx,
        name: step.name,
        capability: step.capability,
        idempotencyKey,
      });
      if (reservation.alreadySucceeded) {
        const savedCtx = this.db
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
        const claims = this.db
          .prepare(
            "SELECT topic, text FROM claims WHERE status = 'active' ORDER BY salience DESC LIMIT 12",
          )
          .all() as Array<{ topic: string; text: string }>;
        const goals = this.db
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
        const claimLines = (collected.claims ?? [])
          .map((c) => `- [${c.topic}] ${c.text}`)
          .join('\n');
        const goalLines = (collected.goals ?? []).map((g) => `- ${g.title}`).join('\n');

        let bodyMd = '';
        if (this.gateway.isTierReady('fast_cheap')) {
          const gen = await this.gateway.generateText({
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
            this.emitBuiltInFlowAborted(currentRun, flow);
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
          this.emitBuiltInFlowAborted(currentRun, flow);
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

        withImmediateTx(this.db, () => {
          this.db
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
            db: this.db,
            dataDir: this.dataDir,
            storagePath,
            bytes: mdBytes,
            previousBytes: null,
          });
          createInitialLibraryRevision({
            db: this.db,
            dataDir: this.dataDir,
            itemId: libId,
            title: flow.titleZh,
            bytes: mdBytes,
            createdAt: nowIso,
          });
          appendEventLog(this.db, {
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
        this.emitBuiltInFlowAborted(currentRun, flow);
        return;
      }
      this.store.completeStep(reservation.step.id, result, {
        nextStep: steps[idx + 1]?.stepId ?? null,
      });
      contextByStep[step.stepId] = result.outputs;
    }

    if (signal?.aborted) {
      this.emitBuiltInFlowAborted(currentRun, flow);
      return;
    }
    this.store.transitionRun(currentRun.id, 'completed', {
      checkpointState: { completed_steps: steps.map((step) => step.stepId), contextByStep },
      nextStep: null,
      reason: 'sop_completed',
    });

    const presented = await presentSopOutcome({
      db: this.db,
      dataDir: this.dataDir,
      run: currentRun,
      isReminder: false,
      isRoutine: Boolean(currentRun.idempotency_key?.startsWith('routine:')),
      ...(this.options?.onPresentation ? { onPresentation: this.options.onPresentation } : {}),
    });
    const nowIso = new Date().toISOString();
    if (presented.errorState) {
      this.emitRunProgress(currentRun, 'needs_attention', 'presentation_unavailable');
    }
    if (presented.deliverToChat) {
      this.postRunReplyToThread(
        deliveryThreadId,
        currentRun.id,
        presented.presentationText,
        nowIso,
        {
          includeDeliverables: presented.includeDeliverables,
        },
      );
    }
    withImmediateTx(this.db, () => {
      this.db
        .prepare('UPDATE runs SET summary_md = ?, updated_at = ? WHERE id = ?')
        .run(projectModelText(presented.presentationText).slice(0, 2000), nowIso, currentRun.id);
    });
    if (!presented.errorState) {
      this.emitRunProgress(currentRun, 'idle', 'delivery_complete', { terminal: true });
    }
    this.onEventsFlushed?.();
  }

  private async executeWithWorkerAdapter(
    run: RunRow,
    helpers?: {
      readonly abortSignal?: AbortSignal | undefined;
      readonly drainSteers?: (() => readonly WorkerSteerMessage[]) | undefined;
    },
  ): Promise<void> {
    const leaseExpiresAt = new Date(Date.now() + 180_000).toISOString();
    if (run.status !== 'running') {
      this.store.transitionRun(run.id, 'running', {
        leaseOwner: 'worker-pool',
        leaseExpiresAt,
      });
    } else {
      withImmediateTx(this.db, () => {
        this.db
          .prepare(
            'UPDATE runs SET lease_owner = ?, lease_expires_at = ?, updated_at = ? WHERE id = ?',
          )
          .run('worker-pool', leaseExpiresAt, new Date().toISOString(), run.id);
      });
    }
    this.onEventsFlushed?.();

    const checkpoint = this.store.getLatestCheckpoint(run.id);
    const metaRow = this.db
      .prepare("SELECT value_json FROM run_context WHERE run_id = ? AND key = 'task_meta'")
      .get(run.id) as { value_json: string } | undefined;
    let taskMeta: Record<string, unknown> = {};
    if (metaRow) {
      try {
        taskMeta = JSON.parse(metaRow.value_json) as Record<string, unknown>;
      } catch {
        taskMeta = {};
      }
    }
    const intent =
      (typeof taskMeta['intent'] === 'string' && taskMeta['intent']) ||
      (typeof checkpoint?.state['intent'] === 'string' && checkpoint.state['intent']) ||
      run.title;

    let criteria: string[] = parseAcceptanceCriteriaJson(run.acceptance_criteria_json);

    const adapterKind = (run.worker_adapter ?? 'builtin') as WorkerAdapterKind;
    const agentRole = normalizeRunAgentRole(run.agent_role);
    const runGoalRow = this.db
      .prepare('SELECT goal_id, goal_base_rev FROM runs WHERE id = ?')
      .get(run.id) as { goal_id: string | null; goal_base_rev: number | null } | undefined;
    const boundGoalId =
      runGoalRow?.goal_id ??
      (typeof taskMeta['goal_id'] === 'string' && taskMeta['goal_id'] ? taskMeta['goal_id'] : null);
    let boundGoalBaseRev: number | null = runGoalRow?.goal_base_rev ?? null;
    if (boundGoalId && agentRole === 'worker') {
      const snapshot = withImmediateTx(this.db, () =>
        ensureGoalWorkspace(this.db, { goalId: boundGoalId, nowIso: new Date().toISOString() }),
      );
      if (boundGoalBaseRev === null) {
        boundGoalBaseRev = snapshot.head_rev;
        withImmediateTx(this.db, () => {
          this.db
            .prepare('UPDATE runs SET goal_base_rev = ? WHERE id = ? AND goal_base_rev IS NULL')
            .run(boundGoalBaseRev, run.id);
        });
      }
      const snapshotDest = resolveSafeDataPath(
        this.dataDir,
        `tasks/${run.id}/goal-workspace`,
      ).absPath;
      materializeGoalWorkspace(this.db, this.dataDir, {
        goalId: boundGoalId,
        rev: boundGoalBaseRev,
        destinationDir: snapshotDest,
      });
      taskMeta = {
        ...taskMeta,
        goal_id: boundGoalId,
        goal_base_rev: boundGoalBaseRev,
        goal_workspace_snapshot_dir: `tasks/${run.id}/goal-workspace`,
        ...(snapshot.workspace_thread_id
          ? { workspace_thread_id: snapshot.workspace_thread_id }
          : {}),
      };
      withImmediateTx(this.db, () => {
        this.db
          .prepare(
            `INSERT INTO run_context (run_id, key, value_json, updated_at)
             VALUES (?, 'task_meta', ?, ?)
             ON CONFLICT(run_id, key) DO UPDATE SET value_json = excluded.value_json, updated_at = excluded.updated_at`,
          )
          .run(run.id, JSON.stringify(taskMeta), new Date().toISOString());
      });
    }
    const deliveryThreadId = (() => {
      const candidate =
        typeof taskMeta['delivery_thread_id'] === 'string' ? taskMeta['delivery_thread_id'] : null;
      if (!candidate) return run.thread_id;
      const row = this.db
        .prepare("SELECT id FROM threads WHERE id = ? AND kind IN ('main','branch')")
        .get(candidate) as { id: string } | undefined;
      return row?.id ?? run.thread_id;
    })();
    if (agentRole !== 'worker' && adapterKind !== 'builtin') {
      // Verifier boundaries are enforced by the built-in role profiles; external execution
      // runtimes have workspace write/exec capabilities and are workers only.
      this.store.transitionRun(run.id, 'failed', {
        reason: `role_adapter_mismatch:${agentRole}:${adapterKind}`,
        acceptanceStatus: 'not_applicable',
      });
      this.onEventsFlushed?.();
      return;
    }
    const adapter = this.workerRuntimeRegistry.get(adapterKind);
    if (!adapter) {
      this.store.transitionRun(run.id, 'failed', {
        reason:
          adapterKind === 'codex' || adapterKind === 'claude_code' || adapterKind === 'http_agent'
            ? `historical_adapter_read_only:${adapterKind}`
            : `Missing runtime ${adapterKind}`,
      });
      return;
    }

    const fallbackAc = new AbortController();
    const abortSignal = helpers?.abortSignal ?? fallbackAc.signal;
    const leaseHeartbeat = setInterval(() => {
      if (abortSignal.aborted) return;
      const now = new Date().toISOString();
      const nextLease = new Date(Date.now() + 180_000).toISOString();
      try {
        withImmediateTx(this.db, () => {
          this.db
            .prepare(
              "UPDATE runs SET lease_expires_at = ?, updated_at = ? WHERE id = ? AND status = 'running'",
            )
            .run(nextLease, now, run.id);
        });
      } catch {
        // Non-fatal if DB closed during shutdown
      }
    }, WORKER_HEARTBEAT_INTERVAL_MS);
    leaseHeartbeat.unref();

    const workspaceSubdir =
      agentRole === 'verifier' &&
      typeof taskMeta['workspace_subdir'] === 'string' &&
      run.parent_run_id !== null &&
      taskMeta['workspace_subdir'] === `tasks/${run.parent_run_id}`
        ? taskMeta['workspace_subdir']
        : `tasks/${run.id}`;
    const buildSpec = () => {
      const latestRun = this.store.getRunById(run.id) ?? run;
      const latestCriteria = parseAcceptanceCriteriaJson(latestRun.acceptance_criteria_json);
      return {
        runId: run.id,
        threadId: run.thread_id,
        traceId: run.trace_id,
        title: latestRun.title,
        intent,
        mode: latestRun.mode,
        sopId: latestRun.sop_id,
        adapter: adapterKind,
        agentRole: normalizeRunAgentRole(latestRun.agent_role),
        acceptanceCriteria: latestCriteria,
        briefVersion: getRunBriefVersion(this.db, run.id),
        workspaceSubdir,
        maxRounds: latestRun.max_rounds,
        maxCostUsd: latestRun.max_cost_usd,
        timeoutMs: latestRun.timeout_ms,
        inputRefs: Array.isArray(taskMeta['input_refs'])
          ? taskMeta['input_refs'].map((r) => String(r))
          : [],
        metadata: {
          ...taskMeta,
          ...(() => {
            try {
              const row = this.db
                .prepare(
                  "SELECT value_json FROM run_context WHERE run_id = ? AND key = 'active_attempt_idempotency_key'",
                )
                .get(run.id) as { value_json: string } | undefined;
              if (!row) return {};
              const parsed = JSON.parse(row.value_json) as { key?: unknown };
              return typeof parsed.key === 'string' && parsed.key.trim()
                ? { repair_idempotency_key: parsed.key.trim() }
                : {};
            } catch {
              return {};
            }
          })(),
        },
      };
    };
    const workerStepContext = {
      db: this.db,
      workerId: run.worker_id ?? run.id,
      deskBridge: this.deskBridge,
    };
    const buildContext = async () => {
      let cachedLiveStatus: SandboxRuntimeStatus | null | undefined;
      const resolveLiveStatus = async (): Promise<SandboxRuntimeStatus | null> => {
        if (cachedLiveStatus !== undefined) return cachedLiveStatus;
        if (!this.options?.sandboxStatus) {
          cachedLiveStatus = null;
          return null;
        }
        try {
          cachedLiveStatus = await this.options.sandboxStatus();
        } catch {
          cachedLiveStatus = null;
        }
        return cachedLiveStatus;
      };
      const sandboxAvailable = await resolveFrozenRunSandboxAvailableAsync(
        this.db,
        run.id,
        async () => {
          if (this.options?.sandboxStatus) {
            const status = await resolveLiveStatus();
            return status?.sandbox_ready === true;
          }
          if (this.options?.sandboxAvailable) {
            return this.options.sandboxAvailable();
          }
          return Boolean(this.options?.sandboxClient);
        },
      );
      const frozenBuildProfile = this.options?.sandboxStatus
        ? await resolveFrozenRunBuildProfileAsync(this.db, run.id, async () => {
            const status = await resolveLiveStatus();
            return deriveBuildProfileCapability(status);
          })
        : readStoredFrozenBuildOrLegacyProfile(this.db, run.id);
      void derivePackageProfileCapability;
      return {
        db: this.db,
        dataDir: this.dataDir,
        gateway: this.gateway,
        approvalGate:
          this.options?.approvalGate ??
          ({
            verifyAndConsumeGrant: () => {
              throw new Error('ApprovalGate unavailable');
            },
          } as unknown as ApprovalGate),
        httpConnector: this.options?.httpConnector,
        githubConnector: this.options?.githubConnector,
        sandboxClient: this.options?.sandboxClient ?? undefined,
        sandboxImage: this.options?.sandboxImage ?? DEFAULT_SANDBOX_IMAGE,
        sandboxAvailable,
        ...combineRunBuildCapability(sandboxAvailable, frozenBuildProfile),
        mcpManager: this.options?.mcpManager,
        browserSessionManager: this.options?.browserSessionManager,
        emailConnector: this.options?.emailConnector,
        expectedRecipients: (() => {
          const raw = taskMeta['expected_recipients'];
          if (!Array.isArray(raw)) return [];
          const out: string[] = [];
          for (const item of raw) {
            if (typeof item !== 'string') continue;
            const normalized = normalizeEmailAddress(item);
            if (normalized && !out.includes(normalized)) out.push(normalized);
          }
          return out;
        })(),
        deskBridge: this.deskBridge,
        preapprovalStore: this.options?.preapprovalStore,
        ...(typeof taskMeta['routine_id'] === 'string'
          ? { routineId: taskMeta['routine_id'] }
          : {}),
        permissionMode:
          taskMeta['permission_mode'] === 'ask' ? ('ask' as const) : ('auto' as const),
        resumedApprovals: this.db
          .prepare(
            `SELECT connector, destination, use_case, scope FROM approvals
           WHERE run_id = ? AND status = 'approved' AND scope = 'once'
             AND consumed_at IS NULL AND expires_at IS NOT NULL AND expires_at > ?
           ORDER BY decided_at DESC LIMIT 5`,
          )
          .all(run.id, new Date().toISOString()) as Array<{
          connector: string;
          destination: string;
          use_case: string;
          scope: 'once' | 'run' | 'always';
        }>,
        resumedCheckpoints: this.db
          .prepare(
            `SELECT id, title, kind, checkpoint_key, status, decision_comment, decided_at
           FROM human_checkpoints
           WHERE run_id = ? AND status IN ('approved', 'changes_requested')
             AND injected_at IS NULL
           ORDER BY decided_at ASC, rowid ASC LIMIT 5`,
          )
          .all(run.id) as Array<{
          id: string;
          title: string;
          kind: 'plan' | 'direction' | 'aesthetic' | 'spend' | 'delivery' | 'custom';
          checkpoint_key: string | null;
          status: 'approved' | 'changes_requested';
          decision_comment: string | null;
          decided_at: string | null;
        }>,
        markCheckpointInjected: (ids: readonly string[]) => {
          new CheckpointStore(this.db).markInjected(ids);
        },
        workerId: run.worker_id ?? run.id,
        briefVersion: getRunBriefVersion(this.db, run.id),
        ...(this.options?.onSkillOutcome ? { onSkillOutcome: this.options.onSkillOutcome } : {}),
        abortSignal,
        onProgress: (state: ProgressState, reason: string) => {
          this.emitRunProgress(run, state, reason);
        },
        drainSteers: () =>
          helpers?.drainSteers ? helpers.drainSteers() : this.signalBus.drainRunSteers(run.id),
        onRuntimeEvent: (event: import('@ailora/protocol').WorkerRuntimeEvent) => {
          if (event.kind === 'failed') {
            this.emitRunProgress(run, 'working', `runtime_event:${event.code}`);
          }
        },
        ...(adapterKind === 'builtin'
          ? {}
          : {
              onStepProgress: (step: {
                readonly name: string;
                readonly capability: string;
                readonly ok: boolean;
                readonly detailMd?: string | undefined;
                readonly meta?: Record<string, unknown> | undefined;
                readonly toolHash?: string | undefined;
              }) => {
                const idx = getNextStepIndex(this.db, run.id);
                recordWorkerStepRow(
                  workerStepContext,
                  run.id,
                  idx,
                  step.name,
                  step.capability,
                  step.ok,
                  step.toolHash,
                  step.detailMd,
                  step.meta,
                );
                this.emitRunProgress(run, 'working', `step:${step.capability}`);
              },
            }),
      };
    };
    const persistSummary = (text: string): void => {
      withImmediateTx(this.db, () => {
        this.db
          .prepare(
            "UPDATE runs SET summary_md = ?, updated_at = ? WHERE id = ? AND status = 'running'",
          )
          .run(projectModelText(text), new Date().toISOString(), run.id);
      });
    };

    let res: WorkerRunResult;
    let roundsSeen = run.current_round ?? 0;
    try {
      const firstContext = await buildContext();
      const resumedCheckpoints = firstContext.resumedCheckpoints ?? [];
      const pendingGateDeliverables = shouldSkipWorkerModelOnApprovedCheckpointResume({
        db: this.db,
        runId: run.id,
        resumedCheckpoints,
      })
        ? loadReplayDeliverables(this.db, run.id, ACCEPTANCE_PENDING_GATE_DELIVERABLES_KEY)
        : null;
      const budgetReplayDeliverables = shouldSkipWorkerModelOnBudgetCheckpointResume({
        db: this.db,
        runId: run.id,
        resumedCheckpoints,
      })
        ? loadReplayDeliverables(this.db, run.id, ACCEPTANCE_BUDGET_RESUME_DELIVERABLES_KEY)
        : null;
      if (!pendingGateDeliverables && !budgetReplayDeliverables) {
        // Any leftover replay payload is stale (e.g. a steer/brief revision arrived); never let
        // it survive into a later resume.
        withImmediateTx(this.db, () => {
          this.db
            .prepare('DELETE FROM run_context WHERE run_id = ? AND key = ?')
            .run(run.id, ACCEPTANCE_BUDGET_RESUME_DELIVERABLES_KEY);
        });
      }
      if (pendingGateDeliverables) {
        firstContext.markCheckpointInjected(resumedCheckpoints.map((item) => item.id));
        const latestForSummary = this.store.getRunById(run.id);
        res = {
          status: 'completed',
          summary: latestForSummary?.summary_md ?? '',
          artifacts: pendingGateDeliverables,
          acceptancePassed: true,
        };
        // Consume the suspended-gate snapshot so a stale replay payload can never be reused.
        withImmediateTx(this.db, () => {
          this.db
            .prepare('DELETE FROM run_context WHERE run_id = ? AND key = ?')
            .run(run.id, ACCEPTANCE_PENDING_GATE_DELIVERABLES_KEY);
        });
      } else if (budgetReplayDeliverables) {
        const latestForSummary = this.store.getRunById(run.id);
        res = {
          status: 'completed',
          summary: latestForSummary?.summary_md ?? '',
          artifacts: budgetReplayDeliverables,
          acceptancePassed: true,
        };
        // Consume the replay payload; another budget pause will persist fresh deliverables.
        withImmediateTx(this.db, () => {
          this.db
            .prepare('DELETE FROM run_context WHERE run_id = ? AND key = ?')
            .run(run.id, ACCEPTANCE_BUDGET_RESUME_DELIVERABLES_KEY);
        });
      } else {
        res = await adapter.execute(buildSpec(), firstContext);
      }
      const emitTerminalNonRunningExit = (
        target: Pick<RunRow, 'id' | 'thread_id' | 'agent_role' | 'parent_run_id'>,
        fallbackReason: string,
      ): void => {
        const current = this.store.getRunById(run.id);
        const terminalFailed =
          current &&
          !current.parent_run_id &&
          agentRole === 'worker' &&
          (current.status === 'failed' || current.status === 'escalated');
        if (terminalFailed) {
          this.emitRunProgress(target, 'needs_attention', 'run_failed');
        } else {
          this.emitRunProgress(target, 'idle', fallbackReason, { terminal: true });
        }
        this.onEventsFlushed?.();
      };
      if (abortSignal.aborted) {
        emitTerminalNonRunningExit(run, 'run_aborted');
        return;
      }
      let latestRun = this.store.getRunById(run.id);
      if (!latestRun || latestRun.status !== 'running') {
        emitTerminalNonRunningExit(run, 'run_no_longer_running');
        return;
      }
      persistSummary(res.summary);
      const activeRun = latestRun;
      criteria = parseAcceptanceCriteriaJson(activeRun.acceptance_criteria_json);

      const handleApprovalInterruption = async (): Promise<boolean> => {
        if (!(res.status === 'interrupted' && res.interruption?.awaiting === 'approval')) {
          return false;
        }
        if (activeRun.parent_run_id || normalizeRunAgentRole(activeRun.agent_role) !== 'worker') {
          // Legacy/defensive (ADR-0040/ADR-0047): under the two-layer model neither workers nor
          // verifiers spawn child runs; a malformed/historical child or non-worker approval
          // interruption never emits user cards or approval rows (fail closed internally) and
          // persists a structured blocked handoff.
          const roleForApproval = normalizeRunAgentRole(activeRun.agent_role);
          persistApprovalBlockedHandoff(this.db, activeRun);
          this.store.transitionRun(run.id, 'failed', {
            reason: activeRun.parent_run_id
              ? `child_approval_forbidden:${roleForApproval}`
              : `role_approval_forbidden:${roleForApproval}`,
            acceptanceStatus: 'not_applicable',
          });
          this.emitRunProgress(
            activeRun,
            activeRun.parent_run_id ? 'idle' : 'needs_attention',
            activeRun.parent_run_id ? 'child_failed' : 'run_failed',
            { terminal: true },
          );
          this.onEventsFlushed?.();
          return true;
        }
        const req = res.interruption!.approval_request;
        const gate = this.options?.approvalGate;
        if (!gate) {
          this.store.transitionRun(run.id, 'failed', {
            reason: 'approval_gate_unavailable',
            acceptanceStatus: 'not_applicable',
          });
          this.emitRunProgress(
            activeRun,
            activeRun.parent_run_id ? 'idle' : 'needs_attention',
            activeRun.parent_run_id ? 'child_failed' : 'run_failed',
            { terminal: true },
          );
          this.onEventsFlushed?.();
          return true;
        }
        let cardMessageId = `msg_${randomUUID()}`;
        let precreated = false;
        let created: ReturnType<typeof gate.createPendingApproval> | undefined;
        const routineId =
          typeof taskMeta['routine_id'] === 'string' ? taskMeta['routine_id'] : undefined;
        if (req.precreated_approval_id) {
          const existing = gate.getById(req.precreated_approval_id);
          if (existing) {
            const cardRow = this.db
              .prepare('SELECT card_message_id FROM approvals WHERE id = ?')
              .get(existing.id) as { card_message_id: string } | undefined;
            if (cardRow) {
              created = existing;
              cardMessageId = cardRow.card_message_id;
              precreated = true;
            }
          }
        }
        if (!created) {
          const approvalDetail = req.detail;
          const offers = buildApprovalAutonomyOffers(this.db, {
            connector: req.connector,
            destination: req.destination,
            use_case: req.use_case,
            risk_tier: req.risk_tier,
            run_id: run.id,
            ...(routineId ? { routine_id: routineId } : {}),
            ...(approvalDetail ? { detail: approvalDetail } : {}),
          });
          created = gate.createPendingApproval({
            runId: run.id,
            cardMessageId,
            connector: req.connector,
            destination: req.destination,
            useCase: req.use_case,
            impactSummary: req.impact_summary,
            scriptPreview: req.script_preview ?? null,
            riskTier: req.risk_tier,
            scope: 'once',
            autonomyOffers: offers,
            ...(approvalDetail ? { actionContext: { ...approvalDetail } } : {}),
          });
        }
        const cardDestination = formatApprovalCardDestination(req.use_case, req.destination);
        const approvalCardInput: Parameters<WorkerDeskBridge['emitApprovalCard']>[0] = {
          threadId: deliveryThreadId,
          runId: run.id,
          cardMessageId,
          approvalId: created.id,
          title: req.impact_summary,
          prompt: req.impact_summary,
          connector: req.connector,
          destination: cardDestination,
          riskTier: req.risk_tier,
          expiresAt: created.expires_at,
          ...(routineId ? { routineId } : {}),
          ...(created.autonomy_offers && created.autonomy_offers.length > 0
            ? { autonomyOffers: created.autonomy_offers }
            : {}),
          useCase: req.use_case,
          ...(req.detail ? { detail: req.detail } : {}),
        };
        persistApprovalBlockedHandoff(this.db, activeRun);
        if (!precreated) {
          this.options?.onApprovalPresentation?.(approvalCardInput);
        }
        this.store.transitionRun(run.id, 'awaiting_approval', {
          reason: 'worker_awaiting_approval',
          currentRound: roundsSeen,
          nextStep: 'awaiting_approval',
          checkpointState: {
            approval_id: created.id,
            awaiting: 'approval',
            approval_request: req,
          },
        });
        this.emitRunProgress(activeRun, 'awaiting_user', 'approval_required');
        this.onEventsFlushed?.();
        return true;
      };

      const denyNonRootHumanInterruption = (kind: 'checkpoint' | 'payment_reconfirm'): boolean => {
        if (!activeRun.parent_run_id && normalizeRunAgentRole(activeRun.agent_role) === 'worker') {
          return false;
        }
        const roleForHuman = normalizeRunAgentRole(activeRun.agent_role);
        persistCheckpointBlockedHandoff(this.db, activeRun);
        this.store.transitionRun(run.id, 'failed', {
          reason: activeRun.parent_run_id
            ? `child_${kind}_forbidden:${roleForHuman}`
            : `role_${kind}_forbidden:${roleForHuman}`,
          acceptanceStatus: 'not_applicable',
        });
        this.emitRunProgress(
          activeRun,
          activeRun.parent_run_id ? 'idle' : 'needs_attention',
          activeRun.parent_run_id ? 'child_failed' : 'run_failed',
          { terminal: true },
        );
        this.onEventsFlushed?.();
        return true;
      };

      const handleCheckpointInterruption = async (
        info: Extract<NonNullable<WorkerRunResult['interruption']>, { awaiting: 'checkpoint' }>,
      ): Promise<boolean> => {
        if (denyNonRootHumanInterruption('checkpoint')) return true;
        const req = info.checkpoint_request;
        const paymentRequest = info.payment_request ?? null;
        const spend = req.spend;
        const fingerprint = req.kind === 'spend' ? canonicalSpendFingerprint(spend ?? {}) : null;
        const fingerprintMatches =
          !info.spend_fingerprint || fingerprint === null || info.spend_fingerprint === fingerprint;
        const completeSpendForMerge = Boolean(
          req.kind === 'spend' &&
          spend?.amount !== undefined &&
          spend.amount > 0 &&
          spend.currency &&
          spend.target,
        );
        const pendingApprovalRow = this.db
          .prepare(
            `SELECT id FROM approvals
             WHERE run_id = ? AND status = 'pending'
               AND (expires_at IS NULL OR expires_at > ?)
             LIMIT 1`,
          )
          .get(run.id, new Date().toISOString()) as { id: string } | undefined;
        const mergePayment = Boolean(
          info.merge_payment &&
          paymentRequest &&
          completeSpendForMerge &&
          fingerprintMatches &&
          paymentRequest.risk_tier === 'high' &&
          (paymentRequest.allowed_scopes?.includes('once') ?? true) &&
          !pendingApprovalRow,
        );
        const store = new CheckpointStore(this.db);
        const cardMessageId = `msg_${randomUUID()}`;
        const created = withImmediateTx(this.db, () => {
          const result = store.createPendingWithCard({
            runId: run.id,
            threadId: deliveryThreadId,
            cardMessageId,
            request: req,
            ...(mergePayment && paymentRequest ? { paymentRequest, mergedPayment: true } : {}),
          });
          persistCheckpointBlockedHandoff(this.db, activeRun, result.checkpoint.id);
          this.store.transitionRun(run.id, 'awaiting_user', {
            reason: 'worker_awaiting_checkpoint',
            currentRound: roundsSeen,
            nextStep: 'awaiting_user',
            checkpointState: {
              awaiting: 'checkpoint',
              checkpoint_id: result.checkpoint.id,
              checkpoint_request: req,
              pending_checkpoint_key: req.checkpoint_key ?? null,
              ...(mergePayment ? { merged_payment: true } : {}),
            },
          });
          return result;
        });
        if (!created.reused) {
          this.onEventsFlushed?.();
        }
        this.emitRunProgress(activeRun, 'awaiting_user', 'checkpoint_required');
        return true;
      };

      const handlePaymentReconfirmInterruption = async (
        info: Extract<
          NonNullable<WorkerRunResult['interruption']>,
          { awaiting: 'payment_reconfirm' }
        >,
      ): Promise<boolean> => {
        if (denyNonRootHumanInterruption('payment_reconfirm')) return true;
        const store = new CheckpointStore(this.db);
        const checkpoint = store.getRowById(info.checkpoint_id);
        if (
          !checkpoint ||
          checkpoint.run_id !== run.id ||
          checkpoint.kind !== 'spend' ||
          checkpoint.status !== 'approved' ||
          checkpoint.consumed_at !== null
        ) {
          this.store.transitionRun(run.id, 'failed', {
            reason: 'payment_checkpoint_invalid',
            acceptanceStatus: 'not_applicable',
          });
          this.emitRunProgress(activeRun, 'needs_attention', 'run_failed', { terminal: true });
          this.onEventsFlushed?.();
          return true;
        }
        const expectedFingerprint =
          checkpoint.spend_fingerprint ?? canonicalSpendFingerprint(info.spend);
        if (info.spend_fingerprint !== expectedFingerprint) {
          // Facts changed: invalidate the stale confirmation and ask for a fresh full merged card.
          return handleCheckpointInterruption({
            awaiting: 'checkpoint',
            checkpoint_request: buildSpendCheckpointRequest(info.spend, {
              impactSummary: info.payment_request.impact_summary,
            }),
            payment_request: info.payment_request,
            merge_payment: true,
            spend_fingerprint: canonicalSpendFingerprint(info.spend),
          });
        }
        const gate = this.options?.approvalGate;
        if (!gate) {
          this.store.transitionRun(run.id, 'failed', {
            reason: 'approval_gate_unavailable',
            acceptanceStatus: 'not_applicable',
          });
          this.emitRunProgress(activeRun, 'needs_attention', 'run_failed', { terminal: true });
          this.onEventsFlushed?.();
          return true;
        }
        const previousApprovalId =
          info.previous_approval_id ?? checkpoint.linked_approval_id ?? null;
        const cardMessageId = `msg_${randomUUID()}`;
        const nowMs = Date.now();
        const createdApproval = withImmediateTx(this.db, () => {
          const approval = gate.createPendingApproval({
            runId: run.id,
            cardMessageId,
            connector: info.payment_request.connector,
            destination: info.payment_request.destination,
            useCase: info.payment_request.use_case,
            impactSummary: info.payment_request.impact_summary,
            scriptPreview: info.payment_request.script_preview ?? null,
            riskTier: 'high',
            scope: 'once',
            checkpointId: checkpoint.id,
            spendFingerprint: expectedFingerprint,
            reissuedFromApprovalId: previousApprovalId,
            nowMs,
          });
          writeApprovalCardInTx(this.db, {
            threadId: deliveryThreadId,
            runId: run.id,
            cardMessageId,
            approvalId: approval.id,
            title: '支付确认已过期',
            prompt: `${info.payment_request.impact_summary}（支付确认已过期，重新确认本次支付：同一目标、金额与币种，15 分钟内有效）`,
            connector: info.payment_request.connector,
            destination: info.payment_request.destination,
            riskTier: 'high',
            scope: 'once',
            expiresAt: approval.expires_at,
            useCase: info.payment_request.use_case,
            scriptPreview: info.payment_request.script_preview ?? null,
            checkpointId: checkpoint.id,
            spendFingerprint: expectedFingerprint,
            paymentReconfirm: true,
            previousApprovalId,
            spend: info.spend,
          });
          store.linkApproval(checkpoint.id, approval.id, nowMs);
          appendAuditLog(this.db, {
            actor: 'system:human-checkpoint',
            plane: 'approval',
            action: 'approval.reissued',
            targetRef: approval.id,
            metadata: {
              run_id: run.id,
              original_approval_id: previousApprovalId,
              checkpoint_id: checkpoint.id,
              spend_fingerprint: expectedFingerprint,
              payment_reconfirm: true,
            },
            timestamp: new Date(nowMs).toISOString(),
          });
          persistApprovalBlockedHandoff(this.db, activeRun);
          this.store.transitionRun(run.id, 'awaiting_approval', {
            reason: 'payment_approval_expired_reconfirm',
            currentRound: roundsSeen,
            nextStep: 'awaiting_approval',
            checkpointState: {
              awaiting: 'approval',
              approval_id: approval.id,
              checkpoint_id: checkpoint.id,
              spend_fingerprint: expectedFingerprint,
              payment_reconfirm: true,
              approval_request: info.payment_request,
            },
          });
          return approval;
        });
        this.emitRunProgress(activeRun, 'awaiting_user', 'approval_required');
        this.onEventsFlushed?.();
        void createdApproval;
        return true;
      };

      const handleHumanInterruption = async (): Promise<boolean> => {
        if (!(res.status === 'interrupted' && res.interruption)) return false;
        if (res.interruption.awaiting === 'approval') {
          return handleApprovalInterruption();
        }
        if (res.interruption.awaiting === 'checkpoint') {
          return handleCheckpointInterruption(res.interruption);
        }
        if (res.interruption.awaiting === 'payment_reconfirm') {
          return handlePaymentReconfirmInterruption(res.interruption);
        }
        return false;
      };

      if (await handleHumanInterruption()) return;

      if (res.status === 'interrupted') {
        res = {
          ...res,
          status: 'failed' as const,
          summary: res.summary || '任务已中断。',
          acceptancePassed: false,
          errorCode: 'ERR_INTERRUPTED',
        };
      }

      if (res.status === 'completed' && adapterKind !== 'builtin' && !abortSignal.aborted) {
        this.publishUnpublishedArtifacts(run.id, workspaceSubdir, res.artifacts);
      }

      const role = normalizeRunAgentRole(activeRun.agent_role);
      if (role === 'verifier') {
        // Verifier runs are bounded read-only subagents; they never enter the user-facing
        // acceptance/presentation pipeline and never produce user bubbles/cards. Their verdict
        // is persisted as a unified VerificationDecision consumed by the dispatcher.
        const decision = recordToolDispatchedVerifierDecision({
          db: this.db,
          verifierRun: activeRun,
          status:
            res.status === 'completed'
              ? 'completed'
              : res.status === 'cancelled'
                ? 'cancelled'
                : 'failed',
          summary: res.summary ?? '',
          ...(res.errorCode ? { errorCode: res.errorCode } : {}),
        });
        if (res.status === 'completed' && decision.verdict !== 'unavailable') {
          persistSummary(`verifier_decision:${decision.verdict}`);
          this.store.transitionRun(run.id, 'completed', {
            currentRound: Math.max(1, roundsSeen),
            reason: 'evaluator_completed',
            acceptanceStatus: decision.verdict === 'pass' ? 'verified_pass' : 'failed',
          });
        } else if (res.status === 'cancelled') {
          this.store.transitionRun(run.id, 'cancelled', {
            reason: 'evaluator_cancelled',
            acceptanceStatus: 'not_applicable',
          });
        } else {
          this.store.transitionRun(run.id, 'failed', {
            reason:
              res.errorMessage ??
              (decision.verdict === 'unavailable' ? 'evaluator_unavailable' : 'evaluator_failed'),
            acceptanceStatus: decision.verdict === 'unavailable' ? 'env_unavailable' : 'failed',
          });
        }
        if (activeRun.parent_run_id) {
          withImmediateTx(this.db, () => {
            appendEventLog(this.db, {
              eventType: 'run.updated',
              entityType: 'run',
              entityId: activeRun.parent_run_id!,
              payload: {
                run_id: activeRun.parent_run_id,
                child_run_id: run.id,
                status: res.status,
              },
              createdAt: new Date().toISOString(),
            });
          });
        }
        this.onEventsFlushed?.();
        return;
      }

      const isRoutineRun = Boolean(run.idempotency_key?.startsWith('routine:'));
      const isReminderRun = run.sop_id === 'sop.reminder.deliver';
      const pipelineResult = await runAcceptancePipeline({
        db: this.db,
        dataDir: this.dataDir,
        store: this.store,
        gateway: this.gateway,
        run: activeRun,
        agentRole: 'worker',
        adapter,
        adapterKind,
        executeAttempt: async (attemptOptions) => {
          const spec = buildSpec();
          if (attemptOptions?.idempotencyKey) {
            return adapter.execute(
              {
                ...spec,
                metadata: {
                  ...(spec.metadata ?? {}),
                  repair_idempotency_key: attemptOptions.idempotencyKey,
                },
              },
              await buildContext(),
            );
          }
          return adapter.execute(spec, await buildContext());
        },
        persistSummary,
        res,
        criteria,
        taskMeta,
        workspaceSubdir,
        abortSignal,
        onProgress: (event) => {
          this.emitRunProgress(activeRun, event.state, event.reason, {
            ...(event.terminal !== undefined ? { terminal: event.terminal } : {}),
          });
        },
        watchObserver: this.watchObserver,
        ...(this.options?.browserSessionManager
          ? { browserPort: this.options.browserSessionManager }
          : {}),
        ...(this.options?.sandboxClient ? { sandboxClient: this.options.sandboxClient } : {}),
        ...(this.options?.sandboxImage ? { sandboxImage: this.options.sandboxImage } : {}),
        workerRegistry: this.workerRegistry,
        ...(this.options?.approvalGate ? { approvalGate: this.options.approvalGate } : {}),
        ...(this.options?.onPresentation ? { onPresentation: this.options.onPresentation } : {}),
        isRoutine: isRoutineRun,
        isReminder: isReminderRun,
      });
      roundsSeen += pipelineResult.roundsDelta;
      if (
        boundGoalId &&
        boundGoalBaseRev !== null &&
        agentRole === 'worker' &&
        pipelineResult.runStatus === 'completed' &&
        pipelineResult.acceptanceStatus === 'verified_pass' &&
        !abortSignal.aborted &&
        this.store.getRunById(run.id)?.status === 'running'
      ) {
        const alreadyCommitted = this.db
          .prepare(
            `SELECT rev FROM goal_workspace_revisions
             WHERE goal_id = ? AND created_by_run_id = ? LIMIT 1`,
          )
          .get(boundGoalId, run.id) as { rev: number } | undefined;
        if (!alreadyCommitted) {
          commitGoalRunArtifacts({
            db: this.db,
            dataDir: this.dataDir,
            goalId: boundGoalId,
            baseRev: boundGoalBaseRev,
            runId: run.id,
            artifacts: pipelineResult.res.artifacts ?? [],
            summary: pipelineResult.errorState
              ? run.title
              : pipelineResult.presentationText || pipelineResult.res.summary,
            attentionGate: this.options?.attentionGate,
          });
        }
      }
      if (abortSignal.aborted) {
        emitTerminalNonRunningExit(activeRun, 'run_aborted');
        return;
      }
      if (pipelineResult.interruption) {
        res = pipelineResult.interruption;
        latestRun = this.store.getRunById(run.id);
        if (!latestRun || latestRun.status !== 'running') {
          emitTerminalNonRunningExit(activeRun, 'run_no_longer_running');
          return;
        }
        if (await handleHumanInterruption()) return;
        res = {
          ...res,
          status: 'failed' as const,
          summary: res.summary || '任务已中断。',
          acceptancePassed: false,
          errorCode: 'ERR_INTERRUPTED',
        };
      }
      latestRun = this.store.getRunById(run.id);
      if (!latestRun || latestRun.status !== 'running') {
        emitTerminalNonRunningExit(activeRun, 'run_no_longer_running');
        return;
      }
      const nowIso = new Date().toISOString();
      const presentationError = pipelineResult.errorState;
      const finalSummary = pipelineResult.presentationText || pipelineResult.res.summary;
      if (finalSummary && !presentationError) persistSummary(finalSummary);
      const preserveCompletedOnPresentationError =
        pipelineResult.runStatus === 'completed' &&
        pipelineResult.action === 'deliver' &&
        pipelineResult.res.status === 'completed';
      if (
        pipelineResult.runStatus === 'completed' &&
        (!presentationError || preserveCompletedOnPresentationError)
      ) {
        // ADR-0089: a presentation prose failure never retroactively fails an already-completed
        // verified deliverable run; keep the true completion/acceptance status and still deliver
        // deterministic deliverable cards below, while clearing raw worker summary_md so
        // unvetted subagent prose never leaks to Goal/Footprint surfaces.
        this.store.transitionRun(run.id, 'completed', {
          currentRound: Math.max(1, roundsSeen),
          reason: presentationError
            ? 'worker_completed_presentation_unavailable'
            : 'worker_completed',
          acceptanceStatus: pipelineResult.acceptanceStatus,
        });
        if (presentationError) {
          this.db.prepare('UPDATE runs SET summary_md = ? WHERE id = ?').run('', run.id);
        }
      } else if (presentationError) {
        this.store.transitionRun(run.id, 'failed', {
          currentRound: Math.max(1, roundsSeen),
          reason: 'presentation_unavailable',
          acceptanceStatus:
            pipelineResult.acceptanceStatus === 'env_unavailable' ? 'env_unavailable' : 'failed',
        });
        this.db.prepare('UPDATE runs SET summary_md = ? WHERE id = ?').run('', run.id);
      } else if (
        pipelineResult.safeSummaryKey === 'budget_checkpoint' &&
        !latestRun.parent_run_id
      ) {
        this.store.transitionRun(run.id, 'paused', {
          currentRound: Math.max(1, roundsSeen),
          reason: 'budget_checkpoint',
          acceptanceStatus: pipelineResult.acceptanceStatus,
          nextStep: 'resume_worker',
          checkpointState: {
            paused_reason: 'budget_checkpoint',
            paused_at: nowIso,
          },
        });
      } else if (pipelineResult.res.status === 'cancelled') {
        this.store.transitionRun(run.id, 'cancelled', {
          reason: 'worker_cancelled',
          acceptanceStatus: 'not_applicable',
        });
      } else {
        this.store.transitionRun(run.id, 'failed', {
          currentRound: Math.max(1, roundsSeen),
          reason: pipelineResult.res.errorMessage ?? 'worker_failed',
          acceptanceStatus: pipelineResult.acceptanceStatus,
        });
      }
      const isChildRun = Boolean(latestRun.parent_run_id);
      const rootWorkerRun = !latestRun.parent_run_id && role === 'worker';
      if (
        !presentationError &&
        pipelineResult.deliverToChat &&
        finalSummary &&
        !isReminderRun &&
        rootWorkerRun
      ) {
        this.postRunReplyToThread(deliveryThreadId, run.id, finalSummary, nowIso, {
          includeDeliverables: pipelineResult.includeDeliverables,
          messageRunId: rootWorkerRun ? run.id : null,
          acceptanceStatus: pipelineResult.acceptanceStatus,
        });
      } else if (
        presentationError &&
        preserveCompletedOnPresentationError &&
        pipelineResult.includeDeliverables &&
        !isReminderRun &&
        !isRoutineRun &&
        rootWorkerRun
      ) {
        // Deliver deterministic board_preview / delivery_group blocks with zero fabricated prose.
        this.postRunReplyToThread(deliveryThreadId, run.id, '', nowIso, {
          includeDeliverables: true,
          messageRunId: run.id,
          acceptanceStatus: pipelineResult.acceptanceStatus,
        });
      }
      if (isChildRun && latestRun.parent_run_id) {
        withImmediateTx(this.db, () => {
          appendEventLog(this.db, {
            eventType: 'run.updated',
            entityType: 'run',
            entityId: latestRun.parent_run_id!,
            payload: {
              run_id: latestRun.parent_run_id,
              child_run_id: run.id,
              status: pipelineResult.res.status,
            },
            createdAt: nowIso,
          });
        });
      }
      if (isChildRun) {
        // Child/subagent outcomes are internal; only root Runs drive user-facing attention states.
        this.emitRunProgress(activeRun, 'idle', 'child_settled', { terminal: true });
      } else {
        const finalKey = pipelineResult.safeSummaryKey;
        if (presentationError) {
          this.emitRunProgress(activeRun, 'needs_attention', 'presentation_unavailable');
        } else if (finalKey === 'billing_pause') {
          this.emitRunProgress(activeRun, 'needs_attention', 'billing_pause');
        } else if (finalKey === 'verifier_unavailable' || finalKey === 'env_unavailable') {
          this.emitRunProgress(activeRun, 'needs_attention', 'env_unavailable');
        } else if (finalKey === 'budget_checkpoint') {
          this.emitRunProgress(activeRun, 'needs_attention', 'budget_checkpoint');
        } else if (finalKey === 'human_changes_requested') {
          this.emitRunProgress(activeRun, 'awaiting_user', 'human_changes_requested');
        } else if (finalKey === 'delivery_failed') {
          this.emitRunProgress(activeRun, 'needs_attention', 'delivery_failed');
        } else if (finalKey === 'needs_user_decision' || finalKey === 'approval_required') {
          this.emitRunProgress(
            activeRun,
            'awaiting_user',
            finalKey === 'approval_required' ? 'approval_required' : 'user_decision_required',
          );
        } else if (pipelineResult.res.status === 'cancelled') {
          this.emitRunProgress(activeRun, 'idle', 'run_cancelled', { terminal: true });
        } else {
          this.emitRunProgress(activeRun, 'idle', 'delivery_complete', { terminal: true });
        }
      }
      this.onEventsFlushed?.();
    } catch (err) {
      const message = err instanceof Error ? err.message : '任务执行异常';
      const pauseAborted = abortSignal.reason === USER_PAUSE_ABORT_REASON;
      let cancelledOrAborted = abortSignal.aborted;
      const failNowIso = new Date().toISOString();
      const safeFailTitle =
        projectModelText(run.title || '这项任务')
          .trim()
          .slice(0, 80) || '这项任务';
      const userFailSummary = `「${safeFailTitle}」执行时遇到异常，已经先停在这里。你可以让我重试，或调整要求后再试。`;
      let transitionedByCatch = false;
      try {
        const current = this.store.getRunById(run.id);
        if (
          current?.status === 'cancelled' ||
          current?.status === 'paused' ||
          current?.status === 'interrupted' ||
          current?.status === 'completed'
        ) {
          cancelledOrAborted = true;
        } else if (current?.status === 'failed' || current?.status === 'escalated') {
          // Watchdog or another terminal failure path already transitioned this run and may
          // have aborted the pool slot; preserve needs_attention instead of clobbering to idle.
          cancelledOrAborted = false;
        }
        if (current && current.status === 'running' && !pauseAborted) {
          persistSummary(userFailSummary);
          this.store.transitionRun(run.id, 'failed', {
            reason: message.slice(0, 300),
            acceptanceStatus: 'failed',
          });
          transitionedByCatch = true;
        }
        if (
          transitionedByCatch &&
          !cancelledOrAborted &&
          !run.parent_run_id &&
          normalizeRunAgentRole(run.agent_role) === 'worker' &&
          run.sop_id !== 'sop.reminder.deliver'
        ) {
          const existingReply = this.db
            .prepare("SELECT 1 FROM messages WHERE run_id = ? AND role = 'ailora' LIMIT 1")
            .get(run.id);
          if (!existingReply) {
            this.postRunReplyToThread(deliveryThreadId, run.id, userFailSummary, failNowIso, {
              includeDeliverables: false,
              messageRunId: run.id,
              acceptanceStatus: 'failed',
            });
          }
        }
      } catch {
        // best-effort terminal transition; never mask the original failure
      }
      if (run.parent_run_id) {
        this.emitRunProgress(run, 'idle', 'child_failed', { terminal: true });
      } else if (cancelledOrAborted) {
        this.emitRunProgress(run, 'idle', 'run_cancelled', { terminal: true });
      } else {
        this.emitRunProgress(run, 'needs_attention', 'run_failed');
      }
      this.onEventsFlushed?.();
    } finally {
      clearInterval(leaseHeartbeat);
    }
  }

  private publishUnpublishedArtifacts(
    runId: string,
    workspaceSubdir: string,
    artifacts: readonly {
      readonly path: string;
      readonly title: string;
      readonly artifactKind:
        'markdown' | 'table' | 'code_diff' | 'mermaid' | 'html_preview' | 'media' | 'file';
      readonly mimeType: string;
      readonly libraryItemId?: string | undefined;
    }[],
  ): void {
    for (const artifact of artifacts) {
      if (artifact.libraryItemId) continue;
      const rel = artifact.path.replace(/\\/g, '/').replace(/^\/+/, '');
      if (!rel) continue;
      // External adapter artifacts are workspace-relative (a workspace may legitimately
      // contain its own `tasks/notes/result.md`); fall back to legacy data-relative paths
      // only when the workspace-relative candidate does not exist.
      const candidates = [`${workspaceSubdir}/${rel}`, rel];
      try {
        let resolved: ReturnType<typeof resolveSafeDataPath> | null = null;
        for (const candidate of candidates) {
          const probe = resolveSafeDataPath(this.dataDir, candidate);
          if (existsSync(probe.absPath) && statSync(probe.absPath).isFile()) {
            resolved = probe;
            break;
          }
        }
        if (!resolved) continue;
        const bytes = readFileSync(resolved.absPath);
        this.deskBridge.publishLibraryItem({
          runId,
          title: artifact.title,
          artifactKind: artifact.artifactKind,
          mimeType: artifact.mimeType,
          bytes,
          tags: ['worker_deliverable', 'external_adapter'],
          sourcePath: rel,
        });
      } catch {
        // Missing or inaccessible external artifacts are skipped without breaking the reply.
      }
    }
    this.deskBridge.flushEvents();
  }

  private runHasDeliverables(runId: string): boolean {
    const row = this.db
      .prepare(
        `WITH RECURSIVE run_tree(id) AS (
           SELECT ?
           UNION ALL
           SELECT r.id FROM runs r JOIN run_tree t ON r.parent_run_id = t.id
         )
         SELECT 1 AS present
         FROM library_items li
         WHERE li.source_run_id IN (SELECT id FROM run_tree) AND li.deleted_at IS NULL
         LIMIT 1`,
      )
      .get(runId) as { present: number } | undefined;
    return Boolean(row);
  }

  private readRunTaskKind(runId: string): string {
    const taskMetaRow = this.db
      .prepare("SELECT value_json FROM run_context WHERE run_id = ? AND key = 'task_meta'")
      .get(runId) as { value_json: string } | undefined;
    try {
      const parsed = JSON.parse(taskMetaRow?.value_json ?? '{}') as {
        task_kind?: unknown;
      };
      return typeof parsed.task_kind === 'string' ? parsed.task_kind : '';
    } catch {
      return '';
    }
  }

  private loadRunDeliveryLedger(runId: string, includeDeliverables: boolean) {
    const libRowsAll = this.db
      .prepare(
        `WITH RECURSIVE run_tree(id) AS (
           SELECT ?
           UNION ALL
           SELECT r.id FROM runs r JOIN run_tree t ON r.parent_run_id = t.id
         )
         SELECT li.id, li.title, li.artifact_kind, li.mime_type, li.bytes, li.created_at,
                r.worker_label AS worker_label
         FROM library_items li
         JOIN runs r ON r.id = li.source_run_id
         WHERE li.source_run_id IN (SELECT id FROM run_tree) AND li.deleted_at IS NULL
         ORDER BY li.created_at DESC`,
      )
      .all(runId) as Array<{
      id: string;
      title: string;
      artifact_kind: string;
      mime_type: string;
      bytes: number;
      created_at: string;
      worker_label: string | null;
    }>;
    // Reopened attempts may publish another copy of the same file. Deliver only the newest
    // version per title/worker so the chat card list matches the final result.
    const seenDeliverables = new Set<string>();
    const libRows = [...libRowsAll]
      .filter((row) => {
        const key = `${row.worker_label ?? ''}::${row.title}`;
        if (seenDeliverables.has(key)) return false;
        seenDeliverables.add(key);
        return true;
      })
      .sort((a, b) => a.created_at.localeCompare(b.created_at));

    const boardRows = includeDeliverables
      ? (this.db
          .prepare(
            `WITH RECURSIVE run_tree(id) AS (
               SELECT ?
               UNION ALL
               SELECT r.id FROM runs r JOIN run_tree t ON r.parent_run_id = t.id
             )
             SELECT b.id, b.slug, b.title, b.entry_library_item_id, b.config_json
             FROM boards b
             LEFT JOIN library_items li ON li.id = b.entry_library_item_id
             WHERE b.deleted_at IS NULL
               AND (
                 (li.deleted_at IS NULL AND li.source_run_id IN (SELECT id FROM run_tree))
                 OR b.source_run_id IN (SELECT id FROM run_tree)
               )
             ORDER BY b.updated_at ASC`,
          )
          .all(runId) as Array<{
          id: string;
          slug: string;
          title: string;
          entry_library_item_id: string | null;
          config_json: string;
        }>)
      : [];

    const boardEntryLibIds = new Set(
      boardRows
        .map((b) => b.entry_library_item_id)
        .filter((v): v is string => typeof v === 'string' && v.length > 0),
    );
    const deliveryRows = includeDeliverables
      ? libRows.filter((li) => !boardEntryLibIds.has(li.id))
      : [];
    return { libRows, boardRows, boardEntryLibIds, deliveryRows };
  }

  private postRunReplyToThread(
    threadId: string,
    runId: string,
    text: string,
    nowIso = new Date().toISOString(),
    options: {
      readonly includeDeliverables?: boolean | undefined;
      readonly messageRunId?: string | null | undefined;
      readonly acceptanceStatus?: string | undefined;
    } = {},
  ): void {
    const includeDeliverables = options.includeDeliverables !== false;
    const messageRunId = options.messageRunId === undefined ? runId : options.messageRunId;
    // Only mark blocks when automatic verification could not run; the card stays visible but
    // carries an honest pending-check badge instead of pretending `verified_pass`.
    const pendingCheck =
      options.acceptanceStatus === 'env_unavailable'
        ? { acceptance_status: 'env_unavailable' as const }
        : {};
    const { boardRows, deliveryRows } = this.loadRunDeliveryLedger(runId, includeDeliverables);
    const runIntentRows = this.db
      .prepare(
        `WITH RECURSIVE run_tree(id) AS (
           SELECT ?
           UNION ALL
           SELECT r.id FROM runs r JOIN run_tree t ON r.parent_run_id = t.id
         )
         SELECT title FROM runs WHERE id IN (SELECT id FROM run_tree)`,
      )
      .all(runId) as Array<{ title: string }>;
    const runIntents = runIntentRows.map((row) => row.title.trim()).filter(Boolean);
    const boardBlocks = boardRows.map((b) => {
      let summary: string | undefined;
      let presentationSurface: 'app_bundle' | undefined;
      try {
        const cfg = JSON.parse(b.config_json) as Record<string, unknown>;
        if (cfg['presentation_surface'] === 'app_bundle') presentationSurface = 'app_bundle';
        const rawSummary = typeof cfg['summary'] === 'string' ? cfg['summary'].trim() : '';
        const looksLikeTaskPrompt =
          rawSummary.length > 120 ||
          /[\r\n]/.test(rawSummary) ||
          runIntents.some(
            (intent) => intent.includes(rawSummary) || rawSummary.includes(intent.slice(0, 60)),
          );
        if (rawSummary && !looksLikeTaskPrompt) {
          summary = rawSummary.slice(0, 220);
        }
      } catch {
        // ignore malformed config_json
      }
      return {
        type: 'board_preview' as const,
        board_id: b.id,
        slug: b.slug,
        title: b.title,
        ...(b.entry_library_item_id ? { library_item_id: b.entry_library_item_id } : {}),
        ...(summary ? { summary } : {}),
        ...(presentationSurface ? { presentation_surface: presentationSurface } : {}),
        ...pendingCheck,
      };
    });
    const deliveryGroup =
      deliveryRows.length > 0
        ? {
            type: 'delivery_group' as const,
            group_id: `dg_${runId}`,
            run_id: runId,
            ...pendingCheck,
            items: deliveryRows.map((li) => ({
              library_item_id: li.id,
              title: li.title,
              kind: li.artifact_kind,
              mime_type: li.mime_type,
              bytes: li.bytes,
              ...(typeof li.worker_label === 'string' ? { worker_label: li.worker_label } : {}),
            })),
          }
        : null;
    const blocks = [...boardBlocks, ...(deliveryGroup ? [deliveryGroup] : [])];
    const trimmedText = projectModelText(text.trim());
    const outgoing: Array<{
      readonly text: string;
      readonly blocks?: typeof blocks | undefined;
      readonly ftsText: string;
    }> = [];
    if (trimmedText) {
      outgoing.push({ text: trimmedText, ftsText: trimmedText });
    }
    if (includeDeliverables && blocks.length > 0) {
      outgoing.push({
        text: '',
        blocks,
        ftsText: deliveryRows.map((a) => a.title).join(' '),
      });
    }
    if (outgoing.length === 0 && trimmedText) {
      outgoing.push({ text: trimmedText, ftsText: trimmedText });
    }
    if (outgoing.length === 0) return;

    const baseMs = Date.parse(nowIso) || Date.now();
    withImmediateTx(this.db, () => {
      outgoing.forEach((item, index) => {
        const msgId = `msg_${randomUUID()}`;
        const createdAt = new Date(baseMs + index).toISOString();
        const contentPayload = {
          text: item.text,
          ...(item.blocks ? { blocks: item.blocks } : {}),
        };
        this.db
          .prepare(
            `INSERT INTO messages (
               id, thread_id, role, content_json, client_mutation_id, run_id, unread, created_at
             ) VALUES (?, ?, 'ailora', ?, NULL, ?, 1, ?)`,
          )
          .run(msgId, threadId, JSON.stringify(contentPayload), messageRunId, createdAt);
        this.db
          .prepare('INSERT INTO messages_fts (message_id, thread_id, body_text) VALUES (?, ?, ?)')
          .run(msgId, threadId, item.ftsText);
        appendEventLog(this.db, {
          eventType: 'message.created',
          entityType: 'message',
          entityId: msgId,
          payload: {
            message_id: msgId,
            thread_id: threadId,
            role: 'ailora',
            run_id: messageRunId,
          },
          createdAt,
        });
      });
      const lastCreatedAt = new Date(baseMs + outgoing.length - 1).toISOString();
      this.db
        .prepare('UPDATE threads SET updated_at = ? WHERE id = ?')
        .run(lastCreatedAt, threadId);
    });
    this.options?.onRunReplyDelivered?.(
      runId,
      new Date(baseMs + outgoing.length - 1).toISOString(),
    );
  }
}

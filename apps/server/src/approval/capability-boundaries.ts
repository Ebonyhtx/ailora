import {
  REVERSIBLE_WRITE_GRANT_USE_CASES,
  isReversibleWriteGrantUseCase,
  type AutonomyGrantKind,
  type BrowserStructuredEffect,
  type RiskTier,
} from '@ailora/protocol';
import type { SpendActionFacts } from './checkpoints.js';

/**
 * Structural capability boundary vocabulary (ADR-0083). This is a closed ontology of typed
 * host capabilities, not a command/URL/keyword allowlist: known typed tools map to their
 * capability class, while anything unclassified fails closed to an explicit user question.
 */
export type PermissionCapability =
  AutonomyGrantKind | 'own_workspace' | 'protected_spend' | 'protected_redline' | 'unknown';

/**
 * Structured browser effects that can complete a payment or other spend-like submission.
 * Arbitrary pages carry no structural payment marker, so these effects are a fail-closed
 * gray area (ADR-0083): they never match a `site` grant and always require a fresh `once`
 * confirmation. Payment-specific snapshot hints (ADR-0046) remain only an auxiliary stricter
 * trigger for the spend checkpoint/high-risk path, never the enforcement boundary.
 */
export const PAYMENT_SENSITIVE_BROWSER_EFFECTS: ReadonlySet<string> = new Set([
  'form_submit',
  'unsafe_http_method',
]);

export function hasPaymentSensitiveBrowserEffect(effects: readonly string[] | undefined): boolean {
  return Boolean(effects?.some((effect) => PAYMENT_SENSITIVE_BROWSER_EFFECTS.has(effect)));
}

export interface PermissionDetail {
  readonly goal_id?: string | undefined;
  readonly relative_path?: string | undefined;
  /** Compound Goal commit paths; a project grant must cover every one of them. */
  readonly required_paths?: readonly string[] | undefined;
  readonly package_identity?: string | undefined;
  readonly project_key?: string | undefined;
  /** True only when the deterministic manifest/lockfile resolver produced this identity. */
  readonly package_resolved?: boolean | undefined;
  readonly recipients?: readonly string[] | undefined;
  readonly to?: readonly string[] | undefined;
  readonly cc?: readonly string[] | undefined;
  readonly bcc?: readonly string[] | undefined;
  readonly account_id?: string | undefined;
  readonly attachments?: boolean | undefined;
  readonly subject?: string | undefined;
  readonly body_bytes?: number | undefined;
  readonly body_source?: string | undefined;
  /** Recipients not present in user-grounded expected_recipients (tainted destination). */
  readonly external_recipients?: readonly string[] | undefined;
  readonly origin?: string | undefined;
  readonly action_class?: 'click' | 'type' | undefined;
  /** Structured browser effects reported by the managed engine for this action. */
  readonly effects?: readonly BrowserStructuredEffect[] | undefined;
  readonly action?: 'click' | 'type' | undefined;
  readonly destinations?: readonly string[] | undefined;
  readonly runner_device_id?: string | undefined;
  readonly runner_permission_request_id?: string | undefined;
  readonly workspace_path?: string | undefined;
  /** Existing `allow web reading` policy fallback for read-only HTTP & clean browser reads, not a grant. */
  readonly allow_default_read?: boolean | undefined;
  /** Host-verified active Chrome extension tab grant matching both tab_id and origin (ADR-0108). */
  readonly extension_tab_granted?: boolean | undefined;
  /** Structural Tier-2/3 MCP tool provenance (ADR-0093). */
  readonly mcp_server_id?: string | undefined;
  readonly mcp_server_name?: string | undefined;
  readonly mcp_tool_name?: string | undefined;
}

export interface PermissionRequest {
  readonly connector: string;
  readonly use_case: string;
  readonly destination: string;
  readonly risk_tier: RiskTier;
  readonly run_id: string;
  readonly routine_id?: string | undefined;
  readonly task_id?: string | undefined;
  readonly thread_id?: string | undefined;
  readonly session_id?: string | undefined;
  readonly capability_hint?: AutonomyGrantKind | undefined;
  readonly detail?: PermissionDetail | undefined;
  readonly spend?: SpendActionFacts | undefined;
  readonly approval_id?: string | undefined;
  readonly permission_mode?: 'auto' | 'ask' | undefined;
  /** Structural origin channel (e.g. `inbound_email`) forcing explicit in-app approval (ADR-0100). */
  readonly origin_channel?: string | undefined;
  /**
   * Preview authorization without consuming a grant or approval or writing audit rows.
   * Used by callers that must validate a compound action (for example a multi-path Goal
   * commit) before committing exactly one consumption.
   */
  readonly dry_run?: boolean | undefined;
  /**
   * Validate and return the matched authorization without consuming its grant/approval yet.
   * Callers (email sends) finalize consumption only after the external action succeeds.
   */
  readonly defer_consumption?: boolean | undefined;
  readonly impact_summary?: string | undefined;
  readonly script_preview?: string | undefined;
  readonly actor?: string | undefined;
  readonly nowMs?: number | undefined;
  /** Extra structured metadata merged into deterministic denial audits (core fields win). */
  readonly audit_metadata?: Readonly<Record<string, unknown>> | undefined;
}

export const OWN_WORKSPACE_REVERSIBLE_SANDBOX_USE_CASES: ReadonlySet<string> = new Set(
  REVERSIBLE_WRITE_GRANT_USE_CASES,
);

export const PACKAGE_INSTALL_IDENTITY_RE =
  /^package:([a-z0-9.+-]+):[A-Za-z0-9._-]+@([0-9a-f]{16,64})$/;

export function isValidPackageInstallIdentity(identity: string | undefined): boolean {
  return typeof identity === 'string' && PACKAGE_INSTALL_IDENTITY_RE.test(identity.trim());
}

export function parsePackageInstallIdentityParts(
  identity: string | undefined,
): { readonly manager: string; readonly digest: string } | null {
  if (!identity) return null;
  const match = PACKAGE_INSTALL_IDENTITY_RE.exec(identity.trim());
  if (!match?.[1] || !match[2]) return null;
  return { manager: match[1], digest: match[2] };
}

/** ADR-0084: typed ACP runner project actions; never own-workspace default-allowed. */
export const RUNNER_PROJECT_USE_CASES: ReadonlySet<string> = new Set([
  'runner_file_read',
  'runner_file_write',
  'runner_command',
]);

export const PROJECT_SANDBOX_USE_CASES: ReadonlySet<string> = new Set([
  ...REVERSIBLE_WRITE_GRANT_USE_CASES,
  ...RUNNER_PROJECT_USE_CASES,
]);

export const READ_SOURCE_USE_CASES: ReadonlySet<string> = new Set([
  'worker_web_fetch',
  'worker_web_search',
  'interaction_web_read',
]);

const PAYMENT_USE_CASES: ReadonlySet<string> = new Set(['browser_purchase']);

const PROTECTED_REDLINE_USE_CASES: ReadonlyMap<string, string> = new Map([
  ['browser_send', 'external_send'],
  ['browser_delete', 'hard_delete'],
  ['browser_fill_credential', 'credentials'],
  ['github_write', 'remote_repository_write'],
  ['mcp_elicitation', 'external_interaction'],
  ['runner_payment', 'payment'],
  ['runner_hard_delete', 'hard_delete'],
  ['runner_external_send', 'external_send'],
  ['runner_credential', 'credentials'],
  ['runner_network', 'network_access'],
  ['runner_remote', 'remote_repository_write'],
]);

export interface PermissionClassification {
  readonly capability: PermissionCapability;
  /** Grants can only match when true; protected/unclassified capabilities never match. */
  readonly grants_allowed: boolean;
  readonly reason_code: string;
}

function normalizeConnector(connector: string): string {
  return connector.trim().toLowerCase();
}

export function isPaymentUseCase(useCase: string): boolean {
  return PAYMENT_USE_CASES.has(useCase.trim());
}

export function isTypedProtectedRedlineUseCase(useCase: string): boolean {
  return PROTECTED_REDLINE_USE_CASES.has(useCase.trim());
}

const SHARED_WORKSPACE_OWN_SUBDIRS: ReadonlySet<string> = new Set([
  'tools',
  'projects',
  'files',
  'agents',
  'runs',
  '.scratch',
]);

const SHARED_GOAL_DEST_RE = /^workspace\/goals\/([A-Za-z0-9_-]{1,128})(?:\/(.+))?$/;

/**
 * Checks whether a sandbox destination targets a projected ADR-0123 Goal workspace
 * (`workspace/goals/<goal-id>(/<rel>)`). Goal writes always go through `project` grants / CAS,
 * never `own_workspace` default-allow.
 */
export function isSharedGoalWorkspaceDestination(destination: string): boolean {
  const norm = destination
    .trim()
    .replace(/\\/g, '/')
    .replace(/^\/+|\/+$/g, '');
  if (!norm || norm.includes('..') || norm.includes('\0') || norm.includes(':')) return false;
  return SHARED_GOAL_DEST_RE.test(norm);
}

/**
 * Checks whether a sandbox destination targets the ADR-0123 shared workspace (`workspace`,
 * `workspace/runs/<slug>-<id>`, `workspace/projects/...`, `workspace/files/...`,
 * `workspace/tools/...`, `workspace/agents/...`, `workspace/.scratch/...`), strictly excluding
 * `workspace/goals/<id>`, `workspace/plugins`, `workspace/plugin-data`, and traversal/secret paths.
 */
export function isOwnSharedWorkspaceDestination(destination: string): boolean {
  const norm = destination
    .trim()
    .replace(/\\/g, '/')
    .replace(/^\/+|\/+$/g, '');
  if (!norm || norm.includes('..') || norm.includes('\0') || norm.includes(':')) return false;
  if (norm === 'workspace') return true;
  if (!norm.startsWith('workspace/')) return false;
  const segments = norm.split('/');
  if (segments.some((seg) => !seg || seg === '.' || seg === '..')) return false;
  const subdir = segments[1] ?? '';
  if (!SHARED_WORKSPACE_OWN_SUBDIRS.has(subdir)) return false;
  // Never allow secret/plugin segments inside own-workspace default-allow.
  for (const seg of segments) {
    const lower = seg.toLowerCase();
    if (
      lower === 'vault' ||
      lower === '.env' ||
      lower.startsWith('.env.') ||
      lower.endsWith('.key') ||
      lower.endsWith('.enc') ||
      lower.endsWith('.db')
    ) {
      return false;
    }
  }
  return true;
}

/**
 * Reversible sandbox work inside the run's own `tasks/<run-id>/` OR ADR-0123 shared workspace
 * (`workspace`, `workspace/runs/<slug>-<id>`, `workspace/{projects,files,tools,agents,.scratch}`)
 * is allowed by default (ADR-0037 / ADR-0123): file writes, build/test commands and reversible
 * sandbox work never create approval cards or capability switches. Goal workspaces
 * (`goal:<id>` and `workspace/goals/<id>`) remain separate `project` boundaries.
 */
export function isOwnWorkspaceReversibleSandboxAction(input: {
  readonly connector: string;
  readonly destination: string;
  readonly use_case: string;
  readonly run_id: string;
  readonly risk_tier?: string | undefined;
}): boolean {
  if (normalizeConnector(input.connector) !== 'sandbox') return false;
  if (input.risk_tier === 'high') return false;
  if (!OWN_WORKSPACE_REVERSIBLE_SANDBOX_USE_CASES.has(input.use_case.trim())) return false;
  const normalizedDestination = input.destination.trim().replace(/\\/g, '/').replace(/\/+$/, '');
  const runId = input.run_id.trim();
  if (!runId) return false;
  if (normalizedDestination === `tasks/${runId}`) return true;
  return isOwnSharedWorkspaceDestination(normalizedDestination);
}

/**
 * ADR-0088: `package_install` and `worker_package_install` are retired in favor of the
 * generic isolated build sandbox (`worker_shell_exec`/`worker_build_run`/`worker_test_run`
 * under `own_workspace_reversible`). Any residual `worker_package_install` request fails closed.
 */
export function isOwnWorkspacePackageInstallAction(_input?: {
  readonly connector: string;
  readonly destination: string;
  readonly use_case: string;
  readonly run_id: string;
  readonly risk_tier?: string | undefined;
  readonly detail?: PermissionDetail | undefined;
}): boolean {
  void _input;
  return false;
}

export function classifyPermissionRequest(request: PermissionRequest): PermissionClassification {
  const connector = normalizeConnector(request.connector);
  const useCase = request.use_case.trim();
  if (
    request.spend !== undefined ||
    isPaymentUseCase(useCase) ||
    (request.capability_hint === undefined &&
      connector === 'browser' &&
      useCase === 'browser_purchase')
  ) {
    return {
      capability: 'protected_spend',
      grants_allowed: false,
      reason_code: 'protected_payment',
    };
  }
  if (PROTECTED_REDLINE_USE_CASES.has(useCase)) {
    return {
      capability: 'protected_redline',
      grants_allowed: false,
      reason_code: PROTECTED_REDLINE_USE_CASES.get(useCase)!,
    };
  }
  if (isOwnWorkspaceReversibleSandboxAction(request)) {
    return {
      capability: 'own_workspace',
      grants_allowed: false,
      reason_code: 'own_workspace_reversible',
    };
  }
  if (request.capability_hint === 'project' && PROJECT_SANDBOX_USE_CASES.has(useCase)) {
    const detail = request.detail;
    const isRunnerUseCase = RUNNER_PROJECT_USE_CASES.has(useCase);
    const hasRunnerTarget =
      connector === 'sandbox' && Boolean(detail?.runner_device_id && detail.workspace_path);
    const hasGoalTarget =
      connector === 'sandbox' &&
      (Boolean(detail?.goal_id) ||
        request.destination.trim().startsWith('goal:') ||
        isSharedGoalWorkspaceDestination(request.destination));
    if (isRunnerUseCase ? hasRunnerTarget : hasGoalTarget) {
      return { capability: 'project', grants_allowed: true, reason_code: 'project_workspace' };
    }
  }
  if (PROJECT_SANDBOX_USE_CASES.has(useCase)) {
    const destination = request.destination.trim();
    const detail = request.detail;
    const isRunnerUseCase = RUNNER_PROJECT_USE_CASES.has(useCase);
    if (
      connector === 'sandbox' &&
      isRunnerUseCase &&
      detail?.runner_device_id &&
      detail.workspace_path
    ) {
      return { capability: 'project', grants_allowed: true, reason_code: 'project_workspace' };
    }
    if (
      connector === 'sandbox' &&
      !isRunnerUseCase &&
      (destination.startsWith('goal:') || isSharedGoalWorkspaceDestination(destination))
    ) {
      return { capability: 'project', grants_allowed: true, reason_code: 'project_workspace' };
    }
    if (
      connector === 'sandbox' &&
      request.capability_hint === 'project' &&
      !isRunnerUseCase &&
      detail?.goal_id
    ) {
      return { capability: 'project', grants_allowed: true, reason_code: 'project_workspace' };
    }
    return {
      capability: 'unknown',
      grants_allowed: false,
      reason_code: 'unclassified_sandbox_target',
    };
  }
  if (useCase === 'worker_package_install' || request.capability_hint === 'package_set') {
    return {
      capability: 'unknown',
      grants_allowed: false,
      reason_code: 'package_set_retired',
    };
  }
  if (connector === 'mcp' || connector.startsWith('mcp:')) {
    if (request.risk_tier === 'high') {
      return {
        capability: 'protected_redline',
        grants_allowed: false,
        reason_code: 'external_tool_high_risk',
      };
    }
    const detailServerId = request.detail?.mcp_server_id?.trim().toLowerCase();
    const connectorServerId = connector.startsWith('mcp:') ? connector.slice(4).trim() : '';
    const toolName = (request.detail?.mcp_tool_name ?? useCase).trim();
    const hasExactMcpToolBinding =
      (request.capability_hint === 'mcp_tool' ||
        Boolean(detailServerId && request.detail?.mcp_tool_name?.trim())) &&
      Boolean(connectorServerId) &&
      (!detailServerId || detailServerId === connectorServerId) &&
      Boolean(toolName) &&
      !toolName.includes('*') &&
      !/\s/.test(toolName);
    if (hasExactMcpToolBinding) {
      return {
        capability: 'mcp_tool',
        grants_allowed: true,
        reason_code: 'mcp_tool',
      };
    }
    return {
      capability: 'protected_redline',
      grants_allowed: false,
      reason_code: 'external_tool_requires_confirmation',
    };
  }
  if (READ_SOURCE_USE_CASES.has(useCase) || request.capability_hint === 'read_source') {
    if (connector === 'http' || connector === 'web') {
      return { capability: 'read_source', grants_allowed: true, reason_code: 'read_source' };
    }
    return {
      capability: 'unknown',
      grants_allowed: false,
      reason_code: 'unclassified_read_source',
    };
  }
  if (connector === 'browser' && !useCase.startsWith('browser_')) {
    return {
      capability: 'unknown',
      grants_allowed: false,
      reason_code: 'unclassified_capability',
    };
  }
  if (
    connector === 'browser' &&
    (useCase === 'browser_navigate' ||
      useCase === 'browser_snapshot' ||
      useCase === 'browser_scroll' ||
      useCase === 'browser_screenshot' ||
      useCase === 'browser_click' ||
      useCase === 'browser_type' ||
      useCase === 'browser_action' ||
      useCase === 'browser_action_unknown' ||
      request.capability_hint === 'site')
  ) {
    if (useCase === 'browser_action_unknown') {
      return {
        capability: 'unknown',
        grants_allowed: false,
        reason_code: 'browser_effect_unknown',
      };
    }
    const effects = request.detail?.effects;
    if (!effects || effects.length === 0) {
      return {
        capability: 'unknown',
        grants_allowed: false,
        reason_code: 'browser_effect_unclassified',
      };
    }
    if (effects.includes('unknown')) {
      return {
        capability: 'unknown',
        grants_allowed: false,
        reason_code: 'browser_effect_unknown',
      };
    }
    if (effects.some((effect) => effect !== 'read_only')) {
      return {
        capability: 'site',
        grants_allowed: true,
        reason_code: 'browser_site_external_effect',
      };
    }
    return { capability: 'site', grants_allowed: true, reason_code: 'browser_site_read_only' };
  }
  if (
    connector === 'email' &&
    (useCase === 'email_send' ||
      useCase === 'send_email' ||
      request.capability_hint === 'email_recipient')
  ) {
    return { capability: 'email_recipient', grants_allowed: true, reason_code: 'email_recipient' };
  }
  if (connector === 'email') {
    return { capability: 'protected_redline', grants_allowed: false, reason_code: 'external_send' };
  }
  if (connector === 'github' || connector.startsWith('github:')) {
    return {
      capability: 'protected_redline',
      grants_allowed: false,
      reason_code: 'remote_repository_write',
    };
  }
  if (connector === 'browser') {
    return {
      capability: 'protected_redline',
      grants_allowed: false,
      reason_code: 'browser_interaction_requires_confirmation',
    };
  }
  if (isReversibleWriteGrantUseCase(useCase)) {
    return { capability: 'unknown', grants_allowed: false, reason_code: 'unclassified_capability' };
  }
  return { capability: 'unknown', grants_allowed: false, reason_code: 'unclassified_capability' };
}

export function isGrantCapability(
  capability: PermissionCapability,
): capability is AutonomyGrantKind {
  return (
    capability === 'project' ||
    capability === 'email_recipient' ||
    capability === 'site' ||
    capability === 'read_source' ||
    capability === 'mcp_tool'
  );
}

export function normalizeReadConnector(connector: string): 'http' | 'web' | 'mcp' | null {
  const clean = normalizeConnector(connector);
  if (clean === 'http') return 'http';
  if (clean === 'web') return 'web';
  if (clean === 'mcp' || clean.startsWith('mcp:')) return 'mcp';
  return null;
}

/** Normalizes a read-source host/origin/mcp target to the stored canonical form. */
export function normalizeReadDestination(connector: string, raw: string): string | null {
  const trimmed = raw.trim();
  if (!trimmed || /\s/.test(trimmed) || trimmed.includes('*')) return null;
  const kind = normalizeReadConnector(connector);
  if (kind === 'mcp') return trimmed;
  if (/^[a-z][a-z0-9+.-]*:\/\//i.test(trimmed)) {
    try {
      const parsed = new URL(trimmed);
      if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return null;
      if (parsed.username || parsed.password) return null;
      return parsed.host.toLowerCase();
    } catch {
      return null;
    }
  }
  const host = trimmed.toLowerCase().replace(/\/+$/, '');
  if (!host || host.includes('/') || host.includes('?') || host.includes('#')) return null;
  return host;
}

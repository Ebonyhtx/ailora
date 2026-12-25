import { randomUUID } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import {
  AiloraError,
  AutonomyGrantSchema,
  AutonomyGrantSpecSchema,
  EmailRecipientScopeSchema,
  McpToolScopeSchema,
  PackageSetScopeSchema,
  ProjectScopeSchema,
  ReadSourceScopeSchema,
  SiteScopeSchema,
  isCanonicalRunnerWorkspacePath,
  isCanonicalWorkspaceRelativePath,
  normalizeOrigin,
  parseReversibleWriteGrantDestination,
  type AutonomyGrant,
  type AutonomyGrantKind,
  type AutonomyGrantSourceKind,
  type AutonomyGrantSpec,
  type AutonomyOffer,
} from '@ailora/protocol';
import {
  appendAuditLog,
  appendEventLog,
  getRunnerDeviceById,
  withImmediateTxIfNeeded,
} from '../db/index.js';
import {
  hasPaymentSensitiveBrowserEffect,
  normalizeReadConnector,
  normalizeReadDestination,
  type PermissionDetail,
} from './capability-boundaries.js';

interface AutonomyGrantRow {
  id: string;
  kind: string;
  scope_json: string;
  constraints_json: string;
  source_kind: string;
  source_ref: string | null;
  created_by_device_id: string | null;
  created_at: string;
  expires_at: string | null;
  max_actions: number | null;
  used_count: number;
  last_used_at: string | null;
  revoked_at: string | null;
  revoked_by_device_id: string | null;
}

function parseJson(raw: string): unknown {
  try {
    return JSON.parse(raw) as unknown;
  } catch {
    return null;
  }
}

export function normalizeAutonomyGrantSpec(raw: AutonomyGrantSpec): AutonomyGrantSpec {
  const parsedResult = AutonomyGrantSpecSchema.safeParse(raw);
  if (!parsedResult.success) {
    throw new AiloraError('ERR_VALIDATION', 'Invalid autonomy grant scope or constraints', {
      details: { issues: parsedResult.error.issues },
    });
  }
  const parsed = parsedResult.data;
  switch (parsed.kind) {
    case 'project': {
      if (parsed.scope.target_kind === 'goal_workspace') {
        const goalId = parsed.scope.goal_id.trim();
        if (!goalId) {
          throw new AiloraError('ERR_VALIDATION', 'Project grant requires a goal id');
        }
        const base = parsed.scope.base_rel_path?.trim();
        return {
          ...parsed,
          scope: {
            target_kind: 'goal_workspace',
            goal_id: goalId,
            ...(base ? { base_rel_path: base } : {}),
          },
          constraints: {
            ...parsed.constraints,
            ...(parsed.constraints.allowed_subpaths
              ? {
                  allowed_subpaths: parsed.constraints.allowed_subpaths.map((path) =>
                    path.trim().replace(/\/+$/, ''),
                  ),
                }
              : {}),
          },
        };
      }
      const workspacePath = parsed.scope.workspace_path.trim().replace(/\/+$/, '');
      if (!isCanonicalRunnerWorkspacePath(workspacePath)) {
        throw new AiloraError('ERR_VALIDATION', 'Project grant workspace path is not canonical');
      }
      return {
        ...parsed,
        scope: {
          target_kind: 'runner_workspace',
          runner_device_id: parsed.scope.runner_device_id.trim(),
          workspace_path: workspacePath,
        },
      };
    }
    case 'email_recipient': {
      const normalized = EmailRecipientScopeSchema.parse({
        ...parsed.scope,
        account_id: parsed.scope.account_id.trim(),
        recipients: [
          ...new Set(parsed.scope.recipients.map((recipient) => recipient.trim().toLowerCase())),
        ],
      });
      return { ...parsed, scope: normalized };
    }
    case 'site': {
      const origin = normalizeOrigin(parsed.scope.origin, { assumeHttps: true });
      if (!origin) {
        throw new AiloraError('ERR_VALIDATION', 'Site grant requires an exact http(s) origin');
      }
      return { ...parsed, scope: SiteScopeSchema.parse({ ...parsed.scope, origin }) };
    }
    case 'read_source': {
      const connector = normalizeReadConnector(parsed.scope.connector);
      if (!connector) {
        throw new AiloraError('ERR_VALIDATION', 'Read-source grant connector is invalid');
      }
      const destinations = parsed.scope.destinations.map((destination) =>
        normalizeReadDestination(connector, destination),
      );
      if (destinations.some((destination) => destination === null)) {
        throw new AiloraError('ERR_VALIDATION', 'Read-source destination is invalid');
      }
      const unique = [...new Set(destinations as string[])];
      return {
        ...parsed,
        scope: ReadSourceScopeSchema.parse({ connector, destinations: unique }),
      };
    }
    case 'package_set': {
      return {
        ...parsed,
        scope: PackageSetScopeSchema.parse({
          project_key: parsed.scope.project_key.trim(),
          package_identity: parsed.scope.package_identity.trim(),
        }),
      };
    }
    case 'mcp_tool': {
      return {
        ...parsed,
        scope: McpToolScopeSchema.parse({
          connector: 'mcp',
          server_id: parsed.scope.server_id.trim().toLowerCase(),
          tool_name: parsed.scope.tool_name.trim(),
        }),
      };
    }
    default: {
      const exhaustive: never = parsed;
      return exhaustive;
    }
  }
}

function rowToGrant(row: AutonomyGrantRow): AutonomyGrant | null {
  const spec = AutonomyGrantSpecSchema.safeParse({
    kind: row.kind,
    scope: parseJson(row.scope_json),
    constraints: parseJson(row.constraints_json),
  });
  if (!spec.success || spec.data.kind !== row.kind) return null;
  const parsed = AutonomyGrantSchema.safeParse({
    id: row.id,
    kind: spec.data.kind,
    scope: spec.data.scope,
    constraints: spec.data.constraints,
    source_kind: row.source_kind,
    source_ref: row.source_ref,
    created_by_device_id: row.created_by_device_id,
    created_at: row.created_at,
    expires_at: row.expires_at,
    max_actions: row.max_actions,
    used_count: row.used_count,
    last_used_at: row.last_used_at,
    revoked_at: row.revoked_at,
    revoked_by_device_id: row.revoked_by_device_id,
  });
  if (!parsed.success || parsed.data.kind !== row.kind) return null;
  return parsed.data;
}

export interface GrantMatchContext {
  readonly capability: AutonomyGrantKind;
  readonly connector: string;
  readonly use_case: string;
  readonly destination: string;
  readonly run_id: string;
  readonly routine_id?: string | undefined;
  readonly task_id?: string | undefined;
  readonly detail?: PermissionDetail | undefined;
  readonly nowMs?: number | undefined;
}

export interface ProjectScopeDenial {
  readonly reason_code: 'project_path_out_of_scope' | 'project_scope_mismatch';
  readonly message: string;
  readonly agent_feedback: string;
  readonly user_summary: string;
  readonly grant_id: string;
}

const PROJECT_SCOPE_DENIAL_COPY: Readonly<
  Record<
    ProjectScopeDenial['reason_code'],
    { readonly message: string; readonly agent_feedback: string; readonly user_summary: string }
  >
> = {
  project_path_out_of_scope: {
    message: 'Project action is outside the handed-over project scope',
    agent_feedback:
      'The requested path is outside the handed-over project scope. Keep work inside the allowed project path or report back to the user instead of retrying outside it.',
    user_summary: '这个操作超出了已经托付的项目范围，已经拦下。',
  },
  project_scope_mismatch: {
    message: 'Project action crosses the handed-over Goal scope',
    agent_feedback:
      'The requested Goal belongs to a different scope than the handed-over project. Stay inside the handed-over Goal or report back to the user instead of retrying across projects.',
    user_summary: '这个操作跨出了已经托付的 Goal 范围，已经拦下。',
  },
};

/**
 * ADR-0084: single audit writer for deterministic policy denials. Email keeps the Phase 2
 * `email.denied` action for continuity; all other capability/scope denials use
 * `permission.denied`. Denials never write a fake approval or consume scope.
 */
export function recordPermissionDeniedAudit(
  db: DatabaseSync,
  input: {
    readonly actor: string;
    readonly runId: string;
    readonly connector: string;
    readonly useCase: string;
    readonly destination: string;
    readonly reasonCode: string;
    readonly policy: string;
    readonly grantId?: string | undefined;
    readonly routineId?: string | undefined;
    readonly taskId?: string | undefined;
    readonly metadata?: Readonly<Record<string, unknown>> | undefined;
    readonly nowMs?: number | undefined;
  },
): void {
  const connector = input.connector.trim().toLowerCase();
  appendAuditLog(db, {
    actor: input.actor,
    plane: 'approval',
    action: connector === 'email' ? 'email.denied' : 'permission.denied',
    targetRef: input.runId,
    metadata: {
      ...(input.metadata ?? {}),
      run_id: input.runId,
      connector,
      use_case: input.useCase.trim(),
      destination: input.destination,
      reason_code: input.reasonCode,
      policy: input.policy,
      ...(input.grantId ? { grant_id: input.grantId } : {}),
      ...(input.routineId ? { routine_id: input.routineId } : {}),
      ...(input.taskId ? { task_id: input.taskId } : {}),
    },
    ...(input.nowMs !== undefined ? { timestamp: new Date(input.nowMs).toISOString() } : {}),
  });
}

function withinPath(target: string, base: string): boolean {
  if (!base) return true;
  return target === base || target.startsWith(`${base}/`);
}

/**
 * Canonical comparison form for runner-local workspace roots. The runner reports its local
 * realpath; Windows drive/UNC paths are compared case-insensitively while POSIX paths keep
 * case. Trailing separators are ignored.
 */
export function normalizeRunnerWorkspacePath(raw: string): string {
  const trimmed = raw.trim().replace(/\/+$/, '');
  if (/^[A-Za-z]:/.test(trimmed) || trimmed.startsWith('\\\\') || trimmed.startsWith('//')) {
    return trimmed.replace(/\\/g, '/').replace(/\/+$/, '').toLowerCase();
  }
  // POSIX paths are case-sensitive and backslash is a literal filename character.
  return trimmed;
}

/** Normalized slash form used for allowed-root containment checks. */
export function runnerWorkspacePathKey(raw: string): string {
  return normalizeRunnerWorkspacePath(raw);
}

/**
 * ADR-0084: a runner-reported workspace must equal one of the canonical absolute roots in
 * the paired device's configured `allowed_workspaces` list (never a client-invented path or
 * a traversal/subdirectory variant). Lexical only; the runner reports local realpaths.
 */
export function isRunnerWorkspaceWithinAllowedRoot(
  allowedRoot: string,
  workspacePath: string,
): boolean {
  if (
    !isCanonicalRunnerWorkspacePath(allowedRoot) ||
    !isCanonicalRunnerWorkspacePath(workspacePath)
  ) {
    return false;
  }
  const root = runnerWorkspacePathKey(allowedRoot);
  const target = runnerWorkspacePathKey(workspacePath);
  return root.length > 0 && target === root;
}

export function isCleanWorkspaceRelativePath(path: string): boolean {
  return isCanonicalWorkspaceRelativePath(path, 400);
}

function constraintScopeMatches(
  grant: AutonomyGrant,
  ctx: GrantMatchContext,
  taskId: string,
): boolean {
  const constraints = grant.constraints as {
    readonly task_id?: string | undefined;
    readonly routine_id?: string | undefined;
  };
  if (constraints.task_id !== undefined && constraints.task_id !== taskId) return false;
  if (constraints.routine_id !== undefined && constraints.routine_id !== ctx.routine_id) {
    return false;
  }
  return true;
}

function grantMatches(grant: AutonomyGrant, ctx: GrantMatchContext): boolean {
  const taskId = ctx.task_id ?? ctx.run_id;
  if (!constraintScopeMatches(grant, ctx, taskId)) return false;
  switch (grant.kind) {
    case 'project': {
      if (ctx.capability !== 'project') return false;
      const scope = ProjectScopeSchema.parse(grant.scope);
      if (scope.target_kind === 'runner_workspace') {
        if (ctx.capability !== 'project') return false;
        const detail = ctx.detail;
        if (!detail?.runner_device_id || !detail.workspace_path) return false;
        if (detail.goal_id || ctx.destination.trim().startsWith('goal:')) return false;
        if (!isCanonicalRunnerWorkspacePath(detail.workspace_path)) return false;
        if (detail.runner_device_id !== scope.runner_device_id) return false;
        if (
          normalizeRunnerWorkspacePath(detail.workspace_path) !==
          normalizeRunnerWorkspacePath(scope.workspace_path)
        ) {
          return false;
        }
        const requiredPaths = detail.required_paths?.length
          ? [...detail.required_paths]
          : detail.relative_path
            ? [detail.relative_path]
            : [];
        if (!requiredPaths.every(isCleanWorkspaceRelativePath)) return false;
        const useCase = ctx.use_case.trim();
        if (
          (useCase === 'runner_file_read' || useCase === 'runner_file_write') &&
          requiredPaths.length === 0
        ) {
          return false;
        }
        const constraints = grant.constraints as {
          readonly allowed_subpaths?: readonly string[] | undefined;
        };
        if (constraints.allowed_subpaths && constraints.allowed_subpaths.length > 0) {
          if (requiredPaths.length === 0) return false;
          if (
            !requiredPaths.every((path) =>
              constraints.allowed_subpaths!.some((subpath) => withinPath(path, subpath)),
            )
          ) {
            return false;
          }
        }
        return true;
      }
      // Goal-workspace grants never match mixed/runner-target details.
      if (
        ctx.detail?.runner_device_id ||
        ctx.detail?.workspace_path ||
        ctx.use_case.trim().startsWith('runner_')
      ) {
        return false;
      }
      const parsedDestination = ctx.destination.trim().startsWith('goal:')
        ? parseReversibleWriteGrantDestination(ctx.destination)
        : null;
      const goalId = ctx.detail?.goal_id ?? parsedDestination?.goal_id;
      const relativePath = ctx.detail?.relative_path ?? parsedDestination?.relative_path;
      if (!goalId || goalId !== scope.goal_id) return false;
      const requiredPaths = ctx.detail?.required_paths?.length
        ? [...ctx.detail.required_paths]
        : relativePath
          ? [relativePath]
          : [];
      if (
        requiredPaths.some(
          (path) => !path || path.startsWith('/') || path.includes('\\') || path.includes('..'),
        )
      ) {
        return false;
      }
      if (
        scope.base_rel_path &&
        (requiredPaths.length === 0 ||
          !requiredPaths.every((path) => withinPath(path, scope.base_rel_path!)))
      ) {
        return false;
      }
      const constraints = grant.constraints as {
        readonly allowed_subpaths?: readonly string[] | undefined;
        readonly package_identity?: string | undefined;
      };
      if (constraints.allowed_subpaths && constraints.allowed_subpaths.length > 0) {
        if (
          requiredPaths.length === 0 ||
          !requiredPaths.every((path) =>
            constraints.allowed_subpaths!.some((subpath) => withinPath(path, subpath)),
          )
        ) {
          return false;
        }
      }
      return true;
    }
    case 'package_set': {
      // ADR-0086: package_set grants are retired; historical rows never participate in matching.
      return false;
    }
    case 'mcp_tool': {
      if (ctx.capability !== 'mcp_tool') return false;
      const scope = McpToolScopeSchema.parse(grant.scope);
      const expectedConnector = `mcp:${scope.server_id}`;
      if (ctx.connector.trim().toLowerCase() !== expectedConnector) return false;
      const requestedServerId = ctx.detail?.mcp_server_id?.trim().toLowerCase();
      if (requestedServerId && requestedServerId !== scope.server_id) return false;
      const requestedTool = (ctx.detail?.mcp_tool_name ?? ctx.use_case).trim();
      if (!requestedTool || requestedTool !== scope.tool_name) return false;
      const constraints = grant.constraints as {
        readonly run_id?: string | undefined;
        readonly task_id?: string | undefined;
        readonly routine_id?: string | undefined;
      };
      if (constraints.run_id !== undefined && constraints.run_id !== ctx.run_id) return false;
      if (
        constraints.task_id !== undefined &&
        constraints.task_id !== (ctx.task_id ?? ctx.run_id)
      ) {
        return false;
      }
      if (constraints.routine_id !== undefined && constraints.routine_id !== ctx.routine_id) {
        return false;
      }
      return true;
    }
    case 'read_source': {
      if (ctx.capability !== 'read_source') return false;
      const scope = ReadSourceScopeSchema.parse(grant.scope);
      const requestedConnector = normalizeReadConnector(ctx.connector);
      if (!requestedConnector || requestedConnector !== scope.connector) return false;
      const requestedRaw = ctx.detail?.destinations?.length
        ? ctx.detail.destinations
        : [ctx.destination];
      const requested = requestedRaw.map((destination) =>
        normalizeReadDestination(ctx.connector, destination),
      );
      if (requested.some((destination) => destination === null)) return false;
      return requested.every((destination) => scope.destinations.includes(destination as string));
    }
    case 'site': {
      if (ctx.capability !== 'site') return false;
      const scope = SiteScopeSchema.parse(grant.scope);
      const rawOrigin = ctx.detail?.origin ?? ctx.destination;
      const origin = normalizeOrigin(rawOrigin, { assumeHttps: true });
      if (!origin || origin !== scope.origin) return false;
      const constraints = grant.constraints as {
        readonly run_id?: string | undefined;
        readonly task_id?: string | undefined;
        readonly routine_id?: string | undefined;
        readonly legacy_action_class?: 'click' | 'type' | undefined;
        readonly allow_external_change?: true | undefined;
      };
      if (constraints.run_id !== undefined && constraints.run_id !== ctx.run_id) return false;
      if (
        constraints.task_id !== undefined &&
        constraints.task_id !== (ctx.task_id ?? ctx.run_id)
      ) {
        return false;
      }
      if (constraints.routine_id !== undefined && constraints.routine_id !== ctx.routine_id) {
        return false;
      }
      const effects = ctx.detail?.effects;
      if (!effects || effects.length === 0 || effects.includes('unknown')) return false;
      // Payment-capable structured effects (form submits / unsafe HTTP methods) cannot be
      // proven non-payment on arbitrary pages, so they are fail-closed and never match a
      // site grant; they always need a fresh once confirmation (ADR-0083).
      if (hasPaymentSensitiveBrowserEffect(effects)) return false;
      const externalChange = effects.some((effect) => effect !== 'read_only');
      const actionClass =
        ctx.detail?.action ??
        ctx.detail?.action_class ??
        (ctx.use_case === 'browser_click'
          ? 'click'
          : ctx.use_case === 'browser_type'
            ? 'type'
            : undefined);
      const legacyInteraction =
        constraints.legacy_action_class !== undefined &&
        actionClass === constraints.legacy_action_class;
      if (externalChange) {
        if (constraints.allow_external_change !== true && !legacyInteraction) return false;
        if (!constraints.task_id && !constraints.run_id && !constraints.routine_id) return false;
      }
      // ADR-0083 Phase 2: structured effects decide interaction authority. A plain site
      // grant covers read-only browsing (navigation/snapshot/scroll/screenshot); click/type
      // interactions require allow_external_change within a task/run/routine (or a legacy
      // action-class migration) and are limited to non-payment effects (read_only/upload/
      // download). Payment-capable effects (form_submit/unsafe_http_method) and unknown
      // effects never match here and stay on the fresh once path. Legacy migrated click/type
      // session grants keep their action-class meaning within their bound run, never gain
      // new offers/constraints, and still block unknown effects at the host guard.
      if (constraints.legacy_action_class !== undefined) {
        if (actionClass !== constraints.legacy_action_class) return false;
      }
      return true;
    }
    case 'email_recipient': {
      if (ctx.capability !== 'email_recipient') return false;
      const scope = EmailRecipientScopeSchema.parse(grant.scope);
      const detail = ctx.detail;
      if (!detail?.account_id || detail.account_id !== scope.account_id) return false;
      if (detail.attachments === true) return false;
      // Never trust a single field: to/cc/bcc expansion must fail closed even if a caller
      // omitted the flattened `recipients` list or only populated one of the fields.
      const rawRecipients = [
        ...(detail.recipients ?? []),
        ...(detail.to ?? []),
        ...(detail.cc ?? []),
        ...(detail.bcc ?? []),
      ];
      const recipients = [
        ...new Set(rawRecipients.map((recipient) => recipient.trim().toLowerCase())),
      ];
      if (recipients.length === 0) return false;
      if (!recipients.every((recipient) => scope.recipients.includes(recipient))) return false;
      const constraints = grant.constraints as {
        readonly allow_attachments?: false | undefined;
        readonly allow_cc_bcc_expansion?: false | undefined;
        readonly subject_max_bytes?: number | undefined;
        readonly max_body_bytes?: number | undefined;
      };
      if (
        constraints.subject_max_bytes !== undefined &&
        (detail.subject === undefined ||
          Buffer.byteLength(detail.subject, 'utf8') > constraints.subject_max_bytes)
      ) {
        return false;
      }
      if (
        constraints.max_body_bytes !== undefined &&
        (detail.body_bytes === undefined || detail.body_bytes > constraints.max_body_bytes)
      ) {
        return false;
      }
      return true;
    }
    default:
      return false;
  }
}

export interface CreateAutonomyGrantInput {
  readonly spec: AutonomyGrantSpec;
  readonly sourceKind: AutonomyGrantSourceKind;
  readonly sourceRef?: string | null | undefined;
  readonly actorDeviceId?: string | null | undefined;
  readonly nowMs?: number | undefined;
  readonly expiresAt?: string | null | undefined;
  readonly maxActions?: number | null | undefined;
}

export interface CreateAutonomyGrantResult {
  readonly grant: AutonomyGrant;
  readonly merged: boolean;
}

export class AutonomyGrantStore {
  constructor(private readonly db: DatabaseSync) {}

  getDatabase(): DatabaseSync {
    return this.db;
  }

  createGrant(input: CreateAutonomyGrantInput): CreateAutonomyGrantResult {
    const spec = normalizeAutonomyGrantSpec(input.spec);
    if (spec.kind === 'package_set') {
      throw new AiloraError(
        'ERR_VALIDATION',
        'package_set grants are retired; task dependency installation is governed by the controlled sandbox package registry',
      );
    }
    const nowMs = input.nowMs ?? Date.now();
    const nowIso = new Date(nowMs).toISOString();
    const expiresAt = input.expiresAt ?? null;
    if (expiresAt !== null) {
      const expiresMs = Date.parse(expiresAt);
      if (!Number.isFinite(expiresMs) || expiresMs <= nowMs) {
        throw new AiloraError('ERR_VALIDATION', 'Autonomy grant expires_at must be in the future');
      }
    }
    const maxActions = input.maxActions ?? null;
    if (maxActions !== null && (!Number.isInteger(maxActions) || maxActions <= 0)) {
      throw new AiloraError('ERR_VALIDATION', 'Autonomy grant max_actions must be positive');
    }
    return withImmediateTxIfNeeded(this.db, () => {
      const existing = this.db
        .prepare(
          `SELECT * FROM autonomy_grants
           WHERE kind = ? AND scope_json = ? AND constraints_json = ? AND revoked_at IS NULL
             AND (expires_at IS NULL OR expires_at > ?)
             AND (max_actions IS NULL OR used_count < max_actions)
           ORDER BY created_at DESC LIMIT 1`,
        )
        .get(spec.kind, JSON.stringify(spec.scope), JSON.stringify(spec.constraints), nowIso) as
        AutonomyGrantRow | undefined;
      if (existing) {
        const grant = rowToGrant(existing);
        if (grant) return { grant, merged: true };
      }
      const id = `ag_${randomUUID()}`;
      this.db
        .prepare(
          `INSERT INTO autonomy_grants (
             id, kind, scope_json, constraints_json, source_kind, source_ref,
             created_by_device_id, created_at, expires_at, max_actions, used_count,
             last_used_at, revoked_at, revoked_by_device_id
           ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, NULL, NULL, NULL)`,
        )
        .run(
          id,
          spec.kind,
          JSON.stringify(spec.scope),
          JSON.stringify(spec.constraints),
          input.sourceKind,
          input.sourceRef ?? null,
          input.actorDeviceId ?? null,
          nowIso,
          expiresAt,
          maxActions,
        );
      appendAuditLog(this.db, {
        actor: input.actorDeviceId ?? 'system:autonomy-grants',
        plane: 'approval',
        action: 'autonomy_grant.created',
        targetRef: id,
        metadata: {
          grant_id: id,
          kind: spec.kind,
          scope: spec.scope,
          constraints: spec.constraints,
          source_kind: input.sourceKind,
          source_ref: input.sourceRef ?? null,
          expires_at: expiresAt,
          max_actions: maxActions,
        },
        timestamp: nowIso,
      });
      appendEventLog(this.db, {
        eventType: 'settings.updated',
        entityType: 'autonomy_grant',
        entityId: id,
        payload: {
          grant_id: id,
          kind: spec.kind,
          created: true,
        },
        createdAt: nowIso,
      });
      const created = this.db.prepare('SELECT * FROM autonomy_grants WHERE id = ?').get(id) as
        AutonomyGrantRow | undefined;
      if (!created) {
        throw new AiloraError('ERR_TX_INVARIANT', 'Failed to reload created autonomy grant');
      }
      const grant = rowToGrant(created);
      if (!grant) {
        throw new AiloraError('ERR_TX_INVARIANT', 'Created autonomy grant failed validation');
      }
      return { grant, merged: false };
    });
  }

  createGrantFromOffer(input: {
    readonly offer: AutonomyOffer;
    readonly sourceKind: AutonomyGrantSourceKind;
    readonly sourceRef: string;
    readonly actorDeviceId?: string | null | undefined;
    readonly nowMs?: number | undefined;
  }): CreateAutonomyGrantResult {
    const spec = normalizeAutonomyGrantSpec(input.offer.grant);
    if (spec.kind === 'project' && spec.scope.target_kind === 'runner_workspace') {
      const scope = spec.scope;
      const device = getRunnerDeviceById(this.db, scope.runner_device_id);
      if (
        !device ||
        device.revoked_at ||
        !device.allowed_workspaces.some((root) =>
          isRunnerWorkspaceWithinAllowedRoot(root, scope.workspace_path),
        )
      ) {
        throw new AiloraError(
          'ERR_APPROVAL_DENIED',
          'Runner workspace grant target is no longer active or allowlisted',
          {
            details: {
              reason_code: 'approval_invalid',
              connector: 'sandbox',
              policy: 'runner_device_inactive',
            },
          },
        );
      }
    }
    const expiresAt = input.offer.expires_at ?? null;
    const maxActions = input.offer.max_actions ?? null;
    return this.createGrant({
      spec: input.offer.grant,
      sourceKind: input.sourceKind,
      sourceRef: input.sourceRef,
      actorDeviceId: input.actorDeviceId,
      nowMs: input.nowMs,
      expiresAt,
      maxActions,
    });
  }

  listAll(includeRevoked = false): readonly AutonomyGrant[] {
    const rows = (includeRevoked
      ? this.db.prepare('SELECT * FROM autonomy_grants ORDER BY created_at DESC LIMIT 1000').all()
      : this.db
          .prepare(
            'SELECT * FROM autonomy_grants WHERE revoked_at IS NULL ORDER BY created_at DESC LIMIT 500',
          )
          .all()) as unknown as AutonomyGrantRow[];
    const grants: AutonomyGrant[] = [];
    for (const row of rows) {
      const grant = rowToGrant(row);
      if (grant) grants.push(grant);
    }
    return grants;
  }

  listActive(nowMs = Date.now()): readonly AutonomyGrant[] {
    const nowIso = new Date(nowMs).toISOString();
    const rows = this.db
      .prepare(
        `SELECT * FROM autonomy_grants
         WHERE revoked_at IS NULL
           AND (expires_at IS NULL OR expires_at > ?)
           AND (max_actions IS NULL OR used_count < max_actions)
         ORDER BY created_at DESC LIMIT 500`,
      )
      .all(nowIso) as unknown as AutonomyGrantRow[];
    const grants: AutonomyGrant[] = [];
    for (const row of rows) {
      const grant = rowToGrant(row);
      if (grant) grants.push(grant);
    }
    return grants;
  }

  getById(id: string): AutonomyGrant | null {
    const row = this.db.prepare('SELECT * FROM autonomy_grants WHERE id = ?').get(id) as
      AutonomyGrantRow | undefined;
    return row ? rowToGrant(row) : null;
  }

  revoke(id: string, actor: string, nowMs = Date.now(), reason?: string): AutonomyGrant {
    const nowIso = new Date(nowMs).toISOString();
    const cleanId = id.trim();
    if (!cleanId) throw new AiloraError('ERR_VALIDATION', 'Authorization id is required');
    return withImmediateTxIfNeeded(this.db, () => {
      const row = this.db.prepare('SELECT * FROM autonomy_grants WHERE id = ?').get(cleanId) as
        AutonomyGrantRow | undefined;
      if (!row) throw new AiloraError('ERR_NOT_FOUND', `Authorization "${cleanId}" not found`);
      if (!row.revoked_at) {
        this.db
          .prepare(
            `UPDATE autonomy_grants
             SET revoked_at = ?, revoked_by_device_id = ?
             WHERE id = ? AND revoked_at IS NULL`,
          )
          .run(nowIso, actor, cleanId);
        appendAuditLog(this.db, {
          actor,
          plane: 'approval',
          action: 'autonomy_grant.revoked',
          targetRef: cleanId,
          metadata: {
            grant_id: cleanId,
            kind: row.kind,
            ...(reason ? { reason } : {}),
          },
          timestamp: nowIso,
        });
        appendEventLog(this.db, {
          eventType: 'settings.updated',
          entityType: 'autonomy_grant',
          entityId: cleanId,
          payload: { grant_id: cleanId, revoked: true },
          createdAt: nowIso,
        });
      }
      const updated = this.db
        .prepare('SELECT * FROM autonomy_grants WHERE id = ?')
        .get(cleanId) as unknown as AutonomyGrantRow;
      const grant = rowToGrant(updated);
      if (!grant) throw new AiloraError('ERR_TX_INVARIANT', 'Revoked grant failed validation');
      return grant;
    });
  }

  /** Revokes every active email-recipient grant bound to a sender account being deleted. */
  revokeForEmailAccount(
    accountId: string,
    actor: string,
    nowMs = Date.now(),
    reason = 'email_account_deleted',
  ): number {
    const nowIso = new Date(nowMs).toISOString();
    return withImmediateTxIfNeeded(this.db, () => {
      const rows = this.db
        .prepare(
          `SELECT id, kind FROM autonomy_grants
           WHERE kind = 'email_recipient' AND revoked_at IS NULL
             AND json_valid(scope_json)
             AND json_extract(scope_json, '$.account_id') = ?
           ORDER BY created_at ASC`,
        )
        .all(accountId) as Array<{ id: string; kind: string }>;
      if (rows.length === 0) return 0;
      const actorDevice = this.db.prepare('SELECT id FROM devices WHERE id = ?').get(actor) as
        { id: string } | undefined;
      const revokedByDeviceId = actorDevice?.id ?? null;
      for (const row of rows) {
        this.db
          .prepare(
            `UPDATE autonomy_grants
             SET revoked_at = ?, revoked_by_device_id = ?
             WHERE id = ? AND revoked_at IS NULL`,
          )
          .run(nowIso, revokedByDeviceId, row.id);
        appendAuditLog(this.db, {
          actor,
          plane: 'approval',
          action: 'autonomy_grant.revoked',
          targetRef: row.id,
          metadata: { grant_id: row.id, kind: row.kind, reason, account_id: accountId },
          timestamp: nowIso,
        });
      }
      appendEventLog(this.db, {
        eventType: 'settings.updated',
        entityType: 'autonomy_grant',
        entityId: 'revoked_email_account',
        payload: { account_id: accountId, revoked_count: rows.length, reason },
        createdAt: nowIso,
      });
      return rows.length;
    });
  }

  /** Revokes every active mcp_tool grant bound to an MCP server being deleted or reconfigured. */
  revokeForMcpServer(
    serverId: string,
    actor: string,
    nowMs = Date.now(),
    reason = 'mcp_server_deleted',
  ): number {
    const cleanServerId = serverId.trim().toLowerCase();
    if (!cleanServerId) return 0;
    const nowIso = new Date(nowMs).toISOString();
    return withImmediateTxIfNeeded(this.db, () => {
      const rows = this.db
        .prepare(
          `SELECT id, kind FROM autonomy_grants
           WHERE kind = 'mcp_tool' AND revoked_at IS NULL
             AND json_valid(scope_json)
             AND lower(json_extract(scope_json, '$.server_id')) = ?
           ORDER BY created_at ASC`,
        )
        .all(cleanServerId) as Array<{ id: string; kind: string }>;
      if (rows.length === 0) return 0;
      const actorDevice = this.db.prepare('SELECT id FROM devices WHERE id = ?').get(actor) as
        { id: string } | undefined;
      const revokedByDeviceId = actorDevice?.id ?? null;
      for (const row of rows) {
        this.db
          .prepare(
            `UPDATE autonomy_grants
             SET revoked_at = ?, revoked_by_device_id = ?
             WHERE id = ? AND revoked_at IS NULL`,
          )
          .run(nowIso, revokedByDeviceId, row.id);
        appendAuditLog(this.db, {
          actor,
          plane: 'approval',
          action: 'autonomy_grant.revoked',
          targetRef: row.id,
          metadata: { grant_id: row.id, kind: row.kind, reason, server_id: cleanServerId },
          timestamp: nowIso,
        });
      }
      appendEventLog(this.db, {
        eventType: 'settings.updated',
        entityType: 'autonomy_grant',
        entityId: 'revoked_mcp_server',
        payload: { server_id: cleanServerId, revoked_count: rows.length, reason },
        createdAt: nowIso,
      });
      return rows.length;
    });
  }

  revokeAll(actor: string, nowMs = Date.now(), reason = 'permissions_reset'): number {
    const nowIso = new Date(nowMs).toISOString();
    return withImmediateTxIfNeeded(this.db, () => {
      const rows = this.db
        .prepare(
          'SELECT id, kind FROM autonomy_grants WHERE revoked_at IS NULL ORDER BY created_at ASC',
        )
        .all() as Array<{ id: string; kind: string }>;
      if (rows.length === 0) return 0;
      const actorDevice = this.db.prepare('SELECT id FROM devices WHERE id = ?').get(actor) as
        { id: string } | undefined;
      const revokedByDeviceId = actorDevice?.id ?? null;
      this.db
        .prepare(
          `UPDATE autonomy_grants
           SET revoked_at = ?, revoked_by_device_id = ?
           WHERE revoked_at IS NULL`,
        )
        .run(nowIso, revokedByDeviceId);
      for (const row of rows) {
        appendAuditLog(this.db, {
          actor,
          plane: 'approval',
          action: 'autonomy_grant.revoked',
          targetRef: row.id,
          metadata: { grant_id: row.id, kind: row.kind, reason },
          timestamp: nowIso,
        });
      }
      appendEventLog(this.db, {
        eventType: 'settings.updated',
        entityType: 'autonomy_grant',
        entityId: 'revoked_all',
        payload: { revoked_count: rows.length, reason },
        createdAt: nowIso,
      });
      return rows.length;
    });
  }

  private matchingCandidates(ctx: GrantMatchContext, nowMs: number): AutonomyGrant[] {
    if (ctx.capability === 'package_set') return [];
    const nowIsoForQuery = new Date(nowMs).toISOString();
    const candidateKinds: AutonomyGrantKind[] = [ctx.capability];
    const candidates: AutonomyGrant[] = [];
    for (const kind of candidateKinds) {
      const rows = this.db
        .prepare(
          `SELECT * FROM autonomy_grants
           WHERE kind = ? AND revoked_at IS NULL
             AND (expires_at IS NULL OR expires_at > ?)
             AND (max_actions IS NULL OR used_count < max_actions)
           ORDER BY created_at ASC LIMIT 200`,
        )
        .all(kind, nowIsoForQuery) as unknown as AutonomyGrantRow[];
      for (const row of rows) {
        const grant = rowToGrant(row);
        if (grant) candidates.push(grant);
      }
    }
    // More specific scopes first: explicit project paths/subpaths before whole-workspace grants.
    candidates.sort((left, right) => grantSpecificity(right, ctx) - grantSpecificity(left, ctx));
    return candidates;
  }

  /**
   * Non-consuming match used for pre-authorization validation (for example multi-path Goal
   * commits). It must never be treated as an authorization source by itself; callers consume
   * through `consumeMatch` (or PermissionEngine) after validating the whole action.
   */
  findMatch(ctx: GrantMatchContext): AutonomyGrant | null {
    const nowMs = ctx.nowMs ?? Date.now();
    for (const candidate of this.matchingCandidates(ctx, nowMs)) {
      if (grantMatchesWithDb(this.db, candidate, ctx)) return candidate;
    }
    return null;
  }

  /**
   * ADR-0084: when a project request did not match any grant, distinguish a deterministic
   * scope/boundary denial (an applicable handover exists but the target is outside/crosses it)
   * from a genuinely missing scope (which should ask the user with an offer). Cross-Goal
   * denial requires the run to be bound to the granted Goal so unrelated projects still ask.
   */
  findProjectScopeDenial(
    ctx: GrantMatchContext,
    options: { readonly runGoalId?: string | null | undefined } = {},
  ): ProjectScopeDenial | null {
    if (ctx.capability !== 'project') return null;
    const nowMs = ctx.nowMs ?? Date.now();
    const taskId = ctx.task_id ?? ctx.run_id;
    const detail = ctx.detail;
    const parsedDestination = ctx.destination.trim().startsWith('goal:')
      ? parseReversibleWriteGrantDestination(ctx.destination)
      : null;
    const targetGoalId = detail?.goal_id ?? parsedDestination?.goal_id ?? null;
    const targetRunnerDeviceId = detail?.runner_device_id ?? null;
    const targetWorkspacePath = detail?.workspace_path
      ? normalizeRunnerWorkspacePath(detail.workspace_path)
      : null;
    let crossGoalGrant: AutonomyGrant | null = null;
    for (const grant of this.listActive(nowMs)) {
      if (grant.kind !== 'project') continue;
      if (!constraintScopeMatches(grant, ctx, taskId)) continue;
      const scope = ProjectScopeSchema.safeParse(grant.scope);
      if (!scope.success) continue;
      if (scope.data.target_kind === 'runner_workspace') {
        if (!targetRunnerDeviceId || !targetWorkspacePath) continue;
        const grantedWorkspace = normalizeRunnerWorkspacePath(scope.data.workspace_path);
        // Deterministic denial only for the same device + same workspace with an out-of-scope
        // target. A target on another workspace/device is a missing scope, not an expansion:
        // fall through to the normal ask/offer flow for that workspace/device.
        if (
          scope.data.runner_device_id === targetRunnerDeviceId &&
          grantedWorkspace === targetWorkspacePath
        ) {
          const copy = PROJECT_SCOPE_DENIAL_COPY.project_path_out_of_scope;
          return { reason_code: 'project_path_out_of_scope', ...copy, grant_id: grant.id };
        }
        continue;
      }
      // Runner targets never consult Goal grants for deterministic scope denials either.
      if (targetRunnerDeviceId || targetWorkspacePath) continue;
      if (!targetGoalId) continue;
      if (scope.data.goal_id === targetGoalId) {
        // Same Goal with an unmatched path/subpath/required-path list: deterministic denial.
        // (Package identity drift is still an ask so a changed manifest can be confirmed.)
        const copy = PROJECT_SCOPE_DENIAL_COPY.project_path_out_of_scope;
        return { reason_code: 'project_path_out_of_scope', ...copy, grant_id: grant.id };
      }
      if (
        options.runGoalId &&
        scope.data.goal_id === options.runGoalId &&
        scope.data.goal_id !== targetGoalId
      ) {
        crossGoalGrant = crossGoalGrant ?? grant;
      }
    }
    if (crossGoalGrant) {
      const copy = PROJECT_SCOPE_DENIAL_COPY.project_scope_mismatch;
      return { reason_code: 'project_scope_mismatch', ...copy, grant_id: crossGoalGrant.id };
    }
    return null;
  }

  /**
   * Applicable active email grants for an account, used to distinguish an un-scoped action
   * (ask once) from an explicit recipient scope expansion (deterministic deny).
   */
  findApplicableEmailGrants(ctx: GrantMatchContext, accountId: string): readonly AutonomyGrant[] {
    const nowMs = ctx.nowMs ?? Date.now();
    const nowIsoForQuery = new Date(nowMs).toISOString();
    const taskId = ctx.task_id ?? ctx.run_id;
    const rows = this.db
      .prepare(
        `SELECT * FROM autonomy_grants
         WHERE kind = 'email_recipient' AND revoked_at IS NULL
           AND (expires_at IS NULL OR expires_at > ?)
           AND (max_actions IS NULL OR used_count < max_actions)
         ORDER BY created_at ASC LIMIT 200`,
      )
      .all(nowIsoForQuery) as unknown as AutonomyGrantRow[];
    const applicable: AutonomyGrant[] = [];
    for (const row of rows) {
      const grant = rowToGrant(row);
      if (!grant || grant.kind !== 'email_recipient') continue;
      const scope = EmailRecipientScopeSchema.safeParse(grant.scope);
      if (!scope.success || scope.data.account_id !== accountId) continue;
      if (!constraintScopeMatches(grant, ctx, taskId)) continue;
      const constraints = grant.constraints as { readonly task_id?: string | undefined };
      if (constraints.task_id && !isActiveRunForGrant(this.db, constraints.task_id)) continue;
      applicable.push(grant);
    }
    return applicable;
  }

  /**
   * Atomic matched-grant consumption. Every successful consumption increments used_count
   * under the same predicate and writes a `permission.auto_allowed` audit record carrying the
   * grant id, action tuple and policy reason. Grants never write a fake user approval.
   */
  consumeMatch(
    ctx: GrantMatchContext,
    actor = 'system:permission-engine',
    onlyGrantId?: string,
  ): AutonomyGrant | null {
    const nowMs = ctx.nowMs ?? Date.now();
    const nowIso = new Date(nowMs).toISOString();
    const taskId = ctx.task_id ?? ctx.run_id;
    return withImmediateTxIfNeeded(this.db, () => {
      const nowIsoForQuery = new Date(nowMs).toISOString();
      const candidates = this.matchingCandidates(ctx, nowMs);
      for (const candidate of candidates) {
        if (onlyGrantId && candidate.id !== onlyGrantId) continue;
        if (!grantMatchesWithDb(this.db, candidate, ctx)) continue;
        const update = this.db
          .prepare(
            `UPDATE autonomy_grants
             SET used_count = used_count + 1, last_used_at = ?
             WHERE id = ? AND revoked_at IS NULL
               AND (expires_at IS NULL OR expires_at > ?)
               AND (max_actions IS NULL OR used_count < max_actions)`,
          )
          .run(nowIso, candidate.id, nowIsoForQuery);
        if (update.changes !== 1) continue;
        const updated = this.db
          .prepare('SELECT * FROM autonomy_grants WHERE id = ?')
          .get(candidate.id) as unknown as AutonomyGrantRow;
        const grant = rowToGrant(updated);
        if (!grant) continue;
        appendAuditLog(this.db, {
          actor,
          plane: 'approval',
          action: 'permission.auto_allowed',
          targetRef: grant.id,
          metadata: {
            reason_code: 'autonomy_grant',
            policy: 'autonomy_grant',
            grant_id: grant.id,
            kind: grant.kind,
            connector: ctx.connector.trim().toLowerCase(),
            use_case: ctx.use_case.trim(),
            destination: ctx.destination.trim(),
            run_id: ctx.run_id,
            ...(ctx.routine_id ? { routine_id: ctx.routine_id } : {}),
            task_id: taskId,
            used_count: grant.used_count,
            max_actions: grant.max_actions,
          },
          timestamp: nowIso,
        });
        return grant;
      }
      return null;
    });
  }

  /**
   * Records a decision that was allowed by an explicit approval or the legacy web-read
   * policy so run footprints can summarize auto vs asked vs granted counts honestly.
   */
  recordPermissionAudit(input: {
    readonly runId: string;
    readonly actor: string;
    readonly reasonCode: string;
    readonly policy: string;
    readonly connector: string;
    readonly useCase: string;
    readonly destination: string;
    readonly grantId?: string | undefined;
    readonly extraMetadata?: Readonly<Record<string, unknown>> | undefined;
    readonly nowMs?: number | undefined;
  }): void {
    appendAuditLog(this.db, {
      actor: input.actor,
      plane: 'approval',
      action: 'permission.auto_allowed',
      targetRef: input.grantId ?? input.runId,
      metadata: {
        ...(input.extraMetadata ?? {}),
        reason_code: input.reasonCode,
        policy: input.policy,
        ...(input.grantId ? { grant_id: input.grantId } : {}),
        connector: input.connector,
        use_case: input.useCase,
        destination: input.destination,
        run_id: input.runId,
      },
      ...(input.nowMs !== undefined ? { timestamp: new Date(input.nowMs).toISOString() } : {}),
    });
  }
}

function requestedGrantPaths(ctx: GrantMatchContext): readonly string[] {
  if (ctx.detail?.required_paths?.length) return ctx.detail.required_paths;
  if (ctx.detail?.relative_path) return [ctx.detail.relative_path];
  if (ctx.destination.trim().startsWith('goal:')) {
    const parsed = parseReversibleWriteGrantDestination(ctx.destination);
    if (parsed?.relative_path) return [parsed.relative_path];
  }
  return [];
}

function grantSpecificity(grant: AutonomyGrant, ctx: GrantMatchContext): number {
  let score = 0;
  if (grant.kind === 'project') {
    const scope = ProjectScopeSchema.parse(grant.scope);
    const constraints = grant.constraints as { readonly allowed_subpaths?: readonly string[] };
    if (scope.target_kind === 'goal_workspace' && scope.base_rel_path) score += 10;
    if (
      (scope.target_kind === 'goal_workspace' || scope.target_kind === 'runner_workspace') &&
      constraints.allowed_subpaths?.length
    ) {
      const requestedPaths = requestedGrantPaths(ctx);
      const covering = constraints.allowed_subpaths.filter((subpath) =>
        requestedPaths.some((path) => withinPath(path, subpath)),
      );
      if (covering.length > 0) {
        const longestCovering = Math.max(...covering.map((subpath) => subpath.length));
        const extra = constraints.allowed_subpaths.length - covering.length;
        // Fractional rank keeps the integer weight tiers while preferring a longer subpath
        // that actually covers the requested path; extra/unrelated subpaths tie-break lower.
        score +=
          5 +
          longestCovering / 1000 -
          extra / 10_000 -
          constraints.allowed_subpaths.length / 1_000_000;
      }
    }
  }
  const constraints = grant.constraints as {
    readonly routine_id?: string;
    readonly task_id?: string;
    readonly run_id?: string;
  };
  if (constraints.task_id) score += 4;
  if (constraints.run_id) score += 4;
  if (constraints.routine_id) score += 2;
  return score;
}

const TERMINAL_RUN_STATUSES = new Set(['completed', 'failed', 'escalated', 'cancelled']);

function isActiveRunForGrant(db: DatabaseSync, runId: string): boolean {
  const run = db.prepare('SELECT status FROM runs WHERE id = ?').get(runId) as
    { status?: string } | undefined;
  if (!run) return false;
  return !TERMINAL_RUN_STATUSES.has(run.status ?? '');
}

function grantMatchesWithDb(
  db: DatabaseSync,
  grant: AutonomyGrant,
  ctx: GrantMatchContext,
): boolean {
  if (!grantMatches(grant, ctx)) return false;
  if (grant.kind === 'site' || grant.kind === 'mcp_tool') {
    const constraints = grant.constraints as {
      readonly run_id?: string | undefined;
      readonly task_id?: string | undefined;
    };
    if (constraints.run_id && !isActiveRunForGrant(db, constraints.run_id)) {
      return false;
    }
    if (constraints.task_id && !isActiveRunForGrant(db, constraints.task_id)) {
      return false;
    }
  }
  if (grant.kind === 'read_source' || grant.kind === 'email_recipient') {
    const constraints = grant.constraints as { readonly task_id?: string | undefined };
    if (constraints.task_id && !isActiveRunForGrant(db, constraints.task_id)) {
      return false;
    }
  }
  return true;
}

export function offerExpiryFromNow(nowMs: number, ttlMs: number): string {
  return new Date(nowMs + ttlMs).toISOString();
}

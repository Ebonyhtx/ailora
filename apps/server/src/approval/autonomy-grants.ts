import { randomUUID } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import {
  AiloraError,
  AutonomyGrantSchema,
  AutonomyGrantSpecSchema,
  EmailRecipientScopeSchema,
  PackageSetScopeSchema,
  ProjectScopeSchema,
  ReadSourceScopeSchema,
  SiteScopeSchema,
  normalizeOrigin,
  parseReversibleWriteGrantDestination,
  type AutonomyGrant,
  type AutonomyGrantKind,
  type AutonomyGrantSourceKind,
  type AutonomyGrantSpec,
  type AutonomyOffer,
} from '@ailora/protocol';
import { appendAuditLog, appendEventLog, withImmediateTxIfNeeded } from '../db/index.js';
import {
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
      const segments = workspacePath.split(/[\\/]/);
      if (
        !workspacePath ||
        workspacePath.includes('*') ||
        segments.some((segment) => segment === '.' || segment === '..')
      ) {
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

function withinPath(target: string, base: string): boolean {
  if (!base) return true;
  return target === base || target.startsWith(`${base}/`);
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
      if (ctx.capability !== 'project' && ctx.capability !== 'package_set') return false;
      const scope = ProjectScopeSchema.parse(grant.scope);
      if (scope.target_kind === 'runner_workspace') {
        const detail = ctx.detail;
        return (
          detail?.runner_device_id === scope.runner_device_id &&
          detail?.workspace_path?.replace(/\/+$/, '') === scope.workspace_path
        );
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
      if (ctx.capability === 'package_set') {
        const identity = ctx.detail?.package_identity;
        if (!identity) return false;
        if (constraints.package_identity && constraints.package_identity !== identity) return false;
      }
      return true;
    }
    case 'package_set': {
      if (ctx.capability !== 'package_set') return false;
      const scope = PackageSetScopeSchema.parse(grant.scope);
      const detail = ctx.detail;
      if (!detail?.package_identity || detail.package_identity !== scope.package_identity) {
        return false;
      }
      if (scope.project_key && detail.project_key !== scope.project_key) return false;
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
      // interactions require allow_external_change within a task/run/routine or a fresh once
      // approval. Legacy migrated click/type session grants keep their exact action-class
      // meaning within their bound run, never gain new offers/constraints, and still block
      // unknown effects (popups/WebSockets/etc.) at the host guard.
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

  revokeAll(actor: string, nowMs = Date.now(), reason = 'permissions_reset'): number {
    const nowIso = new Date(nowMs).toISOString();
    return withImmediateTxIfNeeded(this.db, () => {
      const rows = this.db
        .prepare(
          'SELECT id, kind FROM autonomy_grants WHERE revoked_at IS NULL ORDER BY created_at ASC',
        )
        .all() as Array<{ id: string; kind: string }>;
      if (rows.length === 0) return 0;
      this.db
        .prepare(
          `UPDATE autonomy_grants
           SET revoked_at = ?, revoked_by_device_id = ?
           WHERE revoked_at IS NULL`,
        )
        .run(nowIso, actor);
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
    const nowIsoForQuery = new Date(nowMs).toISOString();
    const candidateKinds: AutonomyGrantKind[] =
      ctx.capability === 'package_set' ? ['package_set', 'project'] : [ctx.capability];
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
    candidates.sort((left, right) => grantSpecificity(right) - grantSpecificity(left));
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
    readonly nowMs?: number | undefined;
  }): void {
    appendAuditLog(this.db, {
      actor: input.actor,
      plane: 'approval',
      action: 'permission.auto_allowed',
      targetRef: input.grantId ?? input.runId,
      metadata: {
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

function grantSpecificity(grant: AutonomyGrant): number {
  let score = 0;
  if (grant.kind === 'package_set') score += 20;
  if (grant.kind === 'project') {
    const scope = ProjectScopeSchema.parse(grant.scope);
    if (scope.target_kind === 'goal_workspace') {
      if (scope.base_rel_path) score += 10;
      const constraints = grant.constraints as { readonly allowed_subpaths?: readonly string[] };
      if (constraints.allowed_subpaths?.length) score += 5;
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
  if (grant.kind === 'site') {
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

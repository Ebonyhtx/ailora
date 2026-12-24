import { Hono } from 'hono';
import { ApprovalPreapprovalCreateSchema, ConnectorPolicyUpsertSchema } from '@ailora/protocol';
import {
  AutonomyGrantStore,
  listActiveAuthorizations,
  listPermissionActivity,
  loadApprovalPolicy,
  revokeAuthorization,
} from '../../approval/index.js';
import { appendAuditLog, appendEventLog, withImmediateTx } from '../../db/index.js';
import { parseJsonRequest, type HonoEnv, type InteractionRouteDeps } from './shared.js';

export function registerPermissionsRoutes(app: Hono<HonoEnv>, deps: InteractionRouteDeps): void {
  const connectorPolicy = deps.connectorPolicy;
  const preapprovalStore = deps.preapprovalStore;
  app.get('/api/connector-policies', (c) => c.json({ items: connectorPolicy.list() }));

  app.put('/api/connector-policies/:connector', async (c) => {
    const body = await parseJsonRequest(c, ConnectorPolicyUpsertSchema);
    const updated = connectorPolicy.set(c.req.param('connector'), body, c.get('session').deviceId);
    deps.wsHub.flushPendingEvents();
    return c.json(updated);
  });

  app.get('/api/authorizations', (c) =>
    c.json({
      items: listActiveAuthorizations(deps.db),
      recent_activity: listPermissionActivity(deps.db),
    }),
  );

  app.post('/api/authorizations/:id/revoke', (c) => {
    const result = revokeAuthorization({
      db: deps.db,
      id: c.req.param('id'),
      actor: c.get('session').deviceId,
    });
    deps.wsHub.flushPendingEvents();
    return c.json(result);
  });

  // Payment range pre-approvals only (<=15 min + fresh once confirmation); non-payment
  // scopes are created exclusively from server offers into `autonomy_grants`.
  app.get('/api/preapprovals', (c) => c.json({ items: preapprovalStore.list() }));

  app.post('/api/preapprovals', async (c) => {
    const body = await parseJsonRequest(c, ApprovalPreapprovalCreateSchema);
    const created = preapprovalStore.create(body, c.get('session').deviceId);
    deps.wsHub.flushPendingEvents();
    return c.json(created, 201);
  });

  app.post('/api/preapprovals/:id/revoke', (c) => {
    const updated = preapprovalStore.revoke(c.req.param('id'), c.get('session').deviceId);
    deps.wsHub.flushPendingEvents();
    return c.json(updated);
  });

  app.post('/api/permissions/reset', (c) => {
    const actor = c.get('session').deviceId;
    const nowMs = Date.now();
    const nowIso = new Date(nowMs).toISOString();
    const connectorPoliciesReset = connectorPolicy.list().length;
    let revokedAutonomyGrants = 0;
    let revokedPreapprovals = 0;
    let revokedLegacyApprovals = 0;
    withImmediateTx(deps.db, () => {
      revokedAutonomyGrants = new AutonomyGrantStore(deps.db).revokeAll(
        actor,
        nowMs,
        'permissions_reset',
      );
      revokedLegacyApprovals = deps.approvalGate.expireLegacyScopedApprovals(
        actor,
        nowMs,
        'permissions_reset',
      );
      const activePreapprovals = deps.db
        .prepare(
          'SELECT id, connector, use_case FROM approval_preapprovals WHERE revoked_at IS NULL',
        )
        .all() as Array<{ id: string; connector: string; use_case: string }>;
      if (activePreapprovals.length > 0) {
        deps.db
          .prepare('UPDATE approval_preapprovals SET revoked_at = ? WHERE revoked_at IS NULL')
          .run(nowIso);
        for (const row of activePreapprovals) {
          appendAuditLog(deps.db, {
            actor,
            plane: 'approval',
            action: 'preapproval.revoked',
            targetRef: row.id,
            metadata: {
              connector: row.connector,
              use_case: row.use_case,
              reason: 'permissions_reset',
            },
            timestamp: nowIso,
          });
        }
        revokedPreapprovals = activePreapprovals.length;
      }
      deps.db.prepare("DELETE FROM system_meta WHERE key = 'approval_policy_v1'").run();
      deps.db.prepare('DELETE FROM connector_policies').run();
      appendAuditLog(deps.db, {
        actor,
        plane: 'approval',
        action: 'permissions.reset',
        targetRef: 'permissions',
        metadata: {
          revoked_autonomy_grants: revokedAutonomyGrants,
          revoked_preapprovals: revokedPreapprovals,
          revoked_legacy_approvals: revokedLegacyApprovals,
          reset_connector_policies: connectorPoliciesReset,
        },
        timestamp: nowIso,
      });
      appendEventLog(deps.db, {
        eventType: 'settings.updated',
        entityType: 'permissions',
        entityId: 'reset',
        payload: {
          revoked_autonomy_grants: revokedAutonomyGrants,
          revoked_preapprovals: revokedPreapprovals,
          revoked_legacy_approvals: revokedLegacyApprovals,
          reset_connector_policies: connectorPoliciesReset,
        },
        createdAt: nowIso,
      });
    });
    deps.wsHub.flushPendingEvents();
    return c.json({
      ok: true,
      revoked_autonomy_grants: revokedAutonomyGrants,
      revoked_preapprovals: revokedPreapprovals,
      reset_connector_policies: connectorPoliciesReset,
      approval_policy: loadApprovalPolicy(deps.db),
    });
  });
}

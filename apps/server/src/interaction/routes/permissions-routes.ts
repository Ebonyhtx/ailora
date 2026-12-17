import { Hono } from 'hono';
import {
  ApprovalPreapprovalCreateSchema,
  ConnectorPolicyUpsertSchema,
  formatApprovalDestinationLabel,
} from '@ailora/protocol';
import {
  BrowserSessionGrantStore,
  listActiveAuthorizations,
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

  app.get('/api/authorizations', (c) => c.json({ items: listActiveAuthorizations(deps.db) }));

  app.post('/api/authorizations/:id/revoke', (c) => {
    const result = revokeAuthorization({
      db: deps.db,
      id: c.req.param('id'),
      actor: c.get('session').deviceId,
    });
    deps.wsHub.flushPendingEvents();
    return c.json(result);
  });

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

  app.get('/api/capability-grants', (c) =>
    c.json({
      items: preapprovalStore.listCapabilityGrants().map((grant) => ({
        ...grant,
        destination_label_zh: formatApprovalDestinationLabel(
          grant.use_case,
          grant.destination,
          'zh',
        ),
        destination_label_en: formatApprovalDestinationLabel(
          grant.use_case,
          grant.destination,
          'en',
        ),
      })),
    }),
  );

  app.post('/api/capability-grants/:id/revoke', (c) => {
    const updated = preapprovalStore.revokeCapabilityGrant(
      c.req.param('id'),
      c.get('session').deviceId,
    );
    deps.wsHub.flushPendingEvents();
    return c.json(updated);
  });

  app.get('/api/browser-session-grants', (c) =>
    c.json({ items: new BrowserSessionGrantStore(deps.db).listActive() }),
  );

  app.post('/api/browser-session-grants/:id/revoke', (c) => {
    const updated = new BrowserSessionGrantStore(deps.db).revoke(
      c.req.param('id'),
      c.get('session').deviceId,
    );
    deps.wsHub.flushPendingEvents();
    return c.json(updated);
  });

  app.post('/api/permissions/reset', (c) => {
    const actor = c.get('session').deviceId;
    const nowIso = new Date().toISOString();
    const connectorPoliciesReset = connectorPolicy.list().length;
    let revokedGrants = 0;
    let revokedPreapprovals = 0;
    let revokedBrowserSessionGrants = 0;
    withImmediateTx(deps.db, () => {
      const activeGrants = deps.db
        .prepare(
          'SELECT id, connector, destination, use_case FROM capability_grants WHERE revoked_at IS NULL',
        )
        .all() as Array<{
        id: string;
        connector: string;
        destination: string;
        use_case: string;
      }>;
      if (activeGrants.length > 0) {
        deps.db
          .prepare(
            'UPDATE capability_grants SET revoked_at = ?, updated_at = ? WHERE revoked_at IS NULL',
          )
          .run(nowIso, nowIso);
        for (const row of activeGrants) {
          appendAuditLog(deps.db, {
            actor,
            plane: 'approval',
            action: 'capability_grant.revoked',
            targetRef: row.id,
            metadata: {
              connector: row.connector,
              destination: row.destination,
              use_case: row.use_case,
              reason: 'permissions_reset',
            },
            timestamp: nowIso,
          });
        }
        revokedGrants = activeGrants.length;
      }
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
      const activeSessionGrants = deps.db
        .prepare(
          `SELECT id, run_id, site, action_class FROM browser_session_grants
         WHERE revoked_at IS NULL`,
        )
        .all() as Array<{ id: string; run_id: string; site: string; action_class: string }>;
      if (activeSessionGrants.length > 0) {
        deps.db
          .prepare('UPDATE browser_session_grants SET revoked_at = ? WHERE revoked_at IS NULL')
          .run(nowIso);
        for (const row of activeSessionGrants) {
          appendAuditLog(deps.db, {
            actor,
            plane: 'approval',
            action: 'browser.session_grant.revoked',
            targetRef: row.id,
            metadata: {
              run_id: row.run_id,
              site: row.site,
              action_class: row.action_class,
              reason: 'permissions_reset',
            },
            timestamp: nowIso,
          });
        }
        revokedBrowserSessionGrants = activeSessionGrants.length;
      }
      deps.db.prepare("DELETE FROM system_meta WHERE key = 'approval_policy_v1'").run();
      deps.db.prepare('DELETE FROM connector_policies').run();
      appendAuditLog(deps.db, {
        actor,
        plane: 'approval',
        action: 'permissions.reset',
        targetRef: 'permissions',
        metadata: {
          revoked_capability_grants: revokedGrants,
          revoked_preapprovals: revokedPreapprovals,
          revoked_browser_session_grants: revokedBrowserSessionGrants,
          reset_connector_policies: connectorPoliciesReset,
        },
        timestamp: nowIso,
      });
      appendEventLog(deps.db, {
        eventType: 'settings.updated',
        entityType: 'permissions',
        entityId: 'reset',
        payload: {
          revoked_capability_grants: revokedGrants,
          revoked_preapprovals: revokedPreapprovals,
          revoked_browser_session_grants: revokedBrowserSessionGrants,
          reset_connector_policies: connectorPoliciesReset,
        },
        createdAt: nowIso,
      });
    });
    deps.wsHub.flushPendingEvents();
    return c.json({
      ok: true,
      revoked_capability_grants: revokedGrants,
      revoked_preapprovals: revokedPreapprovals,
      revoked_browser_session_grants: revokedBrowserSessionGrants,
      reset_connector_policies: connectorPoliciesReset,
      approval_policy: loadApprovalPolicy(deps.db),
    });
  });
}

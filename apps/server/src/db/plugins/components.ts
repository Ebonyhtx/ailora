import { randomUUID } from 'node:crypto';
import {
  AiloraError,
  PLUGIN_CONSECUTIVE_FAILURE_QUARANTINE_THRESHOLD,
  PluginComponentPatchSchema,
  type PluginComponentStatus,
  type PluginComponentType,
  type PluginDetail,
} from '@ailora/protocol';
import { computeMcpComponentDigest, mcpDigestInputFromConfig } from '../../config/plugin-format.js';
import { appendAuditLog, appendEventLog, withImmediateTxIfNeeded } from '../tx.js';
import {
  baseComponentStatus,
  getComponentRow,
  isHookIsolationBlocked,
  parseJson,
  refreshPluginStatus,
  verifyPackagedMcpOnDiskDigest,
} from './helpers.js';
import { ensureMigrated, requirePlugin } from './migration.js';
import { readSnapshotFiles, writeHistorySnapshot } from './snapshots.js';
import type { ComponentRow, PluginStoreContext } from './types.js';

export function approveComponent(
  ctx: PluginStoreContext,
  pluginName: string,
  componentType: PluginComponentType,
  key: string,
  actor: string,
  approvalId?: string | undefined,
  nowIso = new Date().toISOString(),
): PluginDetail {
  ensureMigrated(ctx, nowIso);
  const plugin = requirePlugin(ctx, pluginName);
  if (plugin.built_in) {
    throw new AiloraError('ERR_VALIDATION', 'Built-in plugin components do not need approval');
  }
  const row = getComponentRow(ctx.db, pluginName, componentType, key);
  if (row.status === 'quarantined' || row.vetting_status === 'untrusted_quarantined') {
    throw new AiloraError(
      'ERR_APPROVAL_DENIED',
      'Quarantined components cannot be approved until re-vetted cleanly',
    );
  }
  if (row.status === 'invalid' || row.status === 'unsupported') {
    throw new AiloraError(
      'ERR_VALIDATION',
      `Component "${key}" is ${row.status} and cannot be approved`,
    );
  }
  const config = parseJson<Record<string, unknown>>(row.config_json, {});
  if (componentType === 'hook' && isHookIsolationBlocked(config)) {
    throw new AiloraError(
      'ERR_APPROVAL_DENIED',
      'Third-party plugin host-command hooks are disabled for security isolation and cannot be approved',
    );
  }
  if (componentType === 'mcp') {
    verifyPackagedMcpOnDiskDigest(ctx.dataDir, plugin, row, config, key, 'approving');
  }
  withImmediateTxIfNeeded(ctx.db, () => {
    const enabled = row.enabled === 1;
    const status: PluginComponentStatus = enabled ? 'ready' : 'disabled';
    ctx.db
      .prepare(
        `UPDATE plugin_components
         SET approval_state = 'approved', approved_digest = ?, approval_id = ?, approved_at = ?,
             status = ?, error_json = '{}', updated_at = ?
         WHERE plugin_name = ? AND component_type = ? AND component_key = ?`,
      )
      .run(
        row.digest,
        approvalId ?? `pca_${randomUUID().replace(/-/g, '').slice(0, 12)}`,
        nowIso,
        status,
        nowIso,
        pluginName,
        componentType,
        key,
      );
    refreshPluginStatus(ctx.db, pluginName, nowIso);
    appendAuditLog(ctx.db, {
      actor,
      plane: 'capabilities',
      action: 'plugin.component.approved',
      targetRef: `${pluginName}/${key}`,
      metadata: {
        plugin_name: pluginName,
        component_type: componentType,
        component_key: key,
        digest: row.digest,
        plugin_version: plugin.version,
        ...(config['transport'] ? { transport: config['transport'] } : {}),
      },
      timestamp: nowIso,
    });
    appendEventLog(ctx.db, {
      eventType: 'settings.updated',
      entityType: 'plugin_component',
      entityId: `${pluginName}:${key}`,
      payload: { plugin_name: pluginName, component_key: key, approval_state: 'approved' },
      createdAt: nowIso,
    });
  });
  return requirePlugin(ctx, pluginName);
}

export function revokeComponent(
  ctx: PluginStoreContext,
  pluginName: string,
  componentType: PluginComponentType,
  key: string,
  actor: string,
  nowIso = new Date().toISOString(),
): PluginDetail {
  ensureMigrated(ctx, nowIso);
  const plugin = requirePlugin(ctx, pluginName);
  if (plugin.built_in) {
    throw new AiloraError('ERR_VALIDATION', 'Built-in plugin components are read-only');
  }
  const row = getComponentRow(ctx.db, pluginName, componentType, key);
  if (row.approval_state === 'not_required') {
    throw new AiloraError('ERR_VALIDATION', 'Component does not have an approval to revoke');
  }
  withImmediateTxIfNeeded(ctx.db, () => {
    const status: PluginComponentStatus =
      row.enabled === 1
        ? row.status === 'quarantined'
          ? 'quarantined'
          : 'needs_approval'
        : 'disabled';
    ctx.db
      .prepare(
        `UPDATE plugin_components
         SET approval_state = 'revoked', approved_digest = NULL, approved_at = NULL,
             status = ?, updated_at = ?
         WHERE plugin_name = ? AND component_type = ? AND component_key = ?`,
      )
      .run(status, nowIso, pluginName, componentType, key);
    refreshPluginStatus(ctx.db, pluginName, nowIso);
    appendAuditLog(ctx.db, {
      actor,
      plane: 'capabilities',
      action: 'plugin.component.revoked',
      targetRef: `${pluginName}/${key}`,
      metadata: {
        plugin_name: pluginName,
        component_type: componentType,
        component_key: key,
        digest: row.digest,
      },
      timestamp: nowIso,
    });
    appendEventLog(ctx.db, {
      eventType: 'settings.updated',
      entityType: 'plugin_component',
      entityId: `${pluginName}:${key}`,
      payload: { plugin_name: pluginName, component_key: key, approval_state: 'revoked' },
      createdAt: nowIso,
    });
  });
  return requirePlugin(ctx, pluginName);
}

/**
 * Manual recovery for runtime consecutive-failure quarantine only. Malicious/static-vetting
 * quarantine (`untrusted_quarantined`) can never be bypassed here and requires reinstallation
 * or fresh vetting.
 */
export function restoreComponent(
  ctx: PluginStoreContext,
  pluginName: string,
  componentType: PluginComponentType,
  key: string,
  actor: string,
  nowIso = new Date().toISOString(),
): PluginDetail {
  ensureMigrated(ctx, nowIso);
  const plugin = requirePlugin(ctx, pluginName);
  if (plugin.built_in) {
    throw new AiloraError('ERR_VALIDATION', 'Built-in plugin components are read-only');
  }
  const row = getComponentRow(ctx.db, pluginName, componentType, key);
  if (row.vetting_status === 'untrusted_quarantined') {
    throw new AiloraError(
      'ERR_APPROVAL_DENIED',
      'Untrusted-quarantined components cannot be restored manually; reinstall or re-vet them',
    );
  }
  if (row.status !== 'quarantined' || row.quarantine_reason !== 'consecutive_failures_3') {
    throw new AiloraError('ERR_VALIDATION', 'Component is not quarantined by runtime failures');
  }
  const config = parseJson<Record<string, unknown>>(row.config_json, {});
  if (componentType === 'hook' && isHookIsolationBlocked(config)) {
    throw new AiloraError(
      'ERR_APPROVAL_DENIED',
      'Third-party plugin host-command hooks are disabled for security isolation and cannot be approved',
    );
  }
  if (componentType === 'mcp') {
    verifyPackagedMcpOnDiskDigest(ctx.dataDir, plugin, row, config, key, 'restoring');
  }
  withImmediateTxIfNeeded(ctx.db, () => {
    const status: PluginComponentStatus =
      row.enabled === 1
        ? baseComponentStatus(
            {
              ...row,
              status: 'ready',
              quarantine_reason: null,
              vetting_status: row.vetting_status ?? 'verified',
            },
            config,
          )
        : 'disabled';
    ctx.db
      .prepare(
        `UPDATE plugin_components
         SET status = ?, quarantine_reason = NULL, consecutive_failures = 0,
             error_json = '{}', updated_at = ?
         WHERE plugin_name = ? AND component_type = ? AND component_key = ?`,
      )
      .run(status, nowIso, pluginName, componentType, key);
    refreshPluginStatus(ctx.db, pluginName, nowIso);
    appendAuditLog(ctx.db, {
      actor,
      plane: 'capabilities',
      action: 'plugin.component.restored',
      targetRef: `${pluginName}/${key}`,
      metadata: {
        plugin_name: pluginName,
        component_type: componentType,
        component_key: key,
        consecutive_failures_reset: true,
      },
      timestamp: nowIso,
    });
    appendEventLog(ctx.db, {
      eventType: 'settings.updated',
      entityType: 'plugin_component',
      entityId: `${pluginName}:${key}`,
      payload: { plugin_name: pluginName, component_key: key, restored: true },
      createdAt: nowIso,
    });
  });
  return requirePlugin(ctx, pluginName);
}

/** Persists one plugin dry-run trial result without ever auto-approving or enabling changes. */
export function recordDryRunResult(
  ctx: PluginStoreContext,
  pluginName: string,
  componentType: PluginComponentType,
  key: string,
  trialStatus: 'pending' | 'passed' | 'failed' | 'unavailable',
  trialResult: Record<string, unknown>,
  actor: string,
  nowIso = new Date().toISOString(),
  expectedDigest?: string | undefined,
): PluginDetail {
  ensureMigrated(ctx, nowIso);
  const plugin = requirePlugin(ctx, pluginName);
  if (plugin.built_in) {
    throw new AiloraError('ERR_VALIDATION', 'Built-in plugin components are read-only');
  }
  getComponentRow(ctx.db, pluginName, componentType, key);
  withImmediateTxIfNeeded(ctx.db, () => {
    if (expectedDigest) {
      const result = ctx.db
        .prepare(
          `UPDATE plugin_components
           SET trial_status = ?, trial_result_json = ?, updated_at = ?
           WHERE plugin_name = ? AND component_type = ? AND component_key = ? AND digest = ?`,
        )
        .run(
          trialStatus,
          JSON.stringify(trialResult),
          nowIso,
          pluginName,
          componentType,
          key,
          expectedDigest,
        );
      if (Number(result.changes) === 0) {
        throw new AiloraError(
          'ERR_CONFLICT',
          'Plugin component changed while dry-run was executing; the stale trial result was not recorded',
        );
      }
    } else {
      ctx.db
        .prepare(
          `UPDATE plugin_components
           SET trial_status = ?, trial_result_json = ?, updated_at = ?
           WHERE plugin_name = ? AND component_type = ? AND component_key = ?`,
        )
        .run(trialStatus, JSON.stringify(trialResult), nowIso, pluginName, componentType, key);
    }
    appendAuditLog(ctx.db, {
      actor,
      plane: 'capabilities',
      action: 'plugin.component.dry_run',
      targetRef: `${pluginName}/${key}`,
      metadata: {
        plugin_name: pluginName,
        component_type: componentType,
        component_key: key,
        trial_status: trialStatus,
      },
      timestamp: nowIso,
    });
  });
  return requirePlugin(ctx, pluginName);
}

export function setComponentEnabled(
  ctx: PluginStoreContext,
  pluginName: string,
  componentType: PluginComponentType,
  key: string,
  enabled: boolean,
  actor: string,
  nowIso = new Date().toISOString(),
): PluginDetail {
  ensureMigrated(ctx, nowIso);
  const plugin = requirePlugin(ctx, pluginName);
  if (plugin.built_in) {
    throw new AiloraError('ERR_VALIDATION', 'Built-in plugin components are read-only');
  }
  const row = getComponentRow(ctx.db, pluginName, componentType, key);
  if (row.vetting_status === 'untrusted_quarantined' || row.status === 'quarantined') {
    if (enabled) {
      throw new AiloraError('ERR_APPROVAL_DENIED', 'Quarantined components cannot be enabled');
    }
  }
  if (row.status === 'invalid' || row.status === 'unsupported') {
    throw new AiloraError(
      'ERR_VALIDATION',
      `Component "${key}" is ${row.status} and cannot be toggled`,
    );
  }
  const config = parseJson<Record<string, unknown>>(row.config_json, {});
  if (enabled && componentType === 'hook' && isHookIsolationBlocked(config)) {
    throw new AiloraError(
      'ERR_APPROVAL_DENIED',
      'Third-party plugin host-command hooks are disabled for security isolation and cannot be enabled',
    );
  }
  withImmediateTxIfNeeded(ctx.db, () => {
    const status = enabled ? baseComponentStatus({ ...row, enabled: 1 }, config) : 'disabled';
    ctx.db
      .prepare(
        `UPDATE plugin_components SET enabled = ?, status = ?, updated_at = ?
         WHERE plugin_name = ? AND component_type = ? AND component_key = ?`,
      )
      .run(enabled ? 1 : 0, status, nowIso, pluginName, componentType, key);
    refreshPluginStatus(ctx.db, pluginName, nowIso);
    appendAuditLog(ctx.db, {
      actor,
      plane: 'capabilities',
      action: enabled ? 'plugin.component.enabled' : 'plugin.component.disabled',
      targetRef: `${pluginName}/${key}`,
      metadata: { plugin_name: pluginName, component_key: key, enabled },
      timestamp: nowIso,
    });
    appendEventLog(ctx.db, {
      eventType: 'settings.updated',
      entityType: 'plugin_component',
      entityId: `${pluginName}:${key}`,
      payload: { plugin_name: pluginName, component_key: key, enabled },
      createdAt: nowIso,
    });
  });
  return requirePlugin(ctx, pluginName);
}

export function patchComponent(
  ctx: PluginStoreContext,
  pluginName: string,
  key: string,
  rawPatch: unknown,
  actor: string,
  nowIso = new Date().toISOString(),
): PluginDetail {
  ensureMigrated(ctx, nowIso);
  const plugin = requirePlugin(ctx, pluginName);
  if (plugin.built_in) {
    throw new AiloraError('ERR_VALIDATION', 'Built-in plugin components are read-only');
  }
  const parsedPatch = PluginComponentPatchSchema.safeParse(rawPatch);
  if (!parsedPatch.success) {
    throw new AiloraError('ERR_VALIDATION', 'Invalid plugin component configuration', {
      details: { issues: parsedPatch.error.issues },
    });
  }
  const row = ctx.db
    .prepare(
      `SELECT * FROM plugin_components WHERE plugin_name = ? AND component_key = ?
       ORDER BY CASE component_type WHEN 'mcp' THEN 0 ELSE 1 END LIMIT 1`,
    )
    .get(pluginName, key) as ComponentRow | undefined;
  if (!row) {
    throw new AiloraError('ERR_NOT_FOUND', `Plugin component "${pluginName}/${key}" not found`);
  }
  if (row.component_type !== 'mcp') {
    throw new AiloraError('ERR_VALIDATION', 'Only MCP component policy can be edited here');
  }
  if (
    row.status === 'invalid' ||
    row.status === 'unsupported' ||
    row.status === 'quarantined' ||
    row.vetting_status === 'untrusted_quarantined'
  ) {
    throw new AiloraError(
      'ERR_VALIDATION',
      `Component "${key}" is ${row.status} and cannot be configured`,
    );
  }
  const config = parseJson<Record<string, unknown>>(row.config_json, {});
  const transport = String(config['transport'] ?? config['type'] ?? '');
  if (transport === 'stdio_sandbox' && parsedPatch.data.elicitation_policy !== undefined) {
    throw new AiloraError(
      'ERR_VALIDATION',
      'Sandboxed stdio MCP components do not support elicitation policy (always declined)',
    );
  }
  const nextConfig: Record<string, unknown> = {
    ...config,
    ...(parsedPatch.data.elicitation_policy
      ? { elicitation_policy: parsedPatch.data.elicitation_policy }
      : {}),
    ...(parsedPatch.data.default_risk_tier
      ? { default_risk_tier: parsedPatch.data.default_risk_tier }
      : {}),
  };
  const serverKey = String(config['server_key'] ?? row.component_key);
  const digestOptions = verifyPackagedMcpOnDiskDigest(
    ctx.dataDir,
    plugin,
    row,
    config,
    row.component_key,
    'configuring',
  );
  const nextDigest = computeMcpComponentDigest(
    String(nextConfig['plugin_version'] ?? plugin.version),
    mcpDigestInputFromConfig(serverKey, nextConfig),
    digestOptions,
  );
  const capturePreviousApproved =
    nextDigest !== row.digest &&
    row.approval_state === 'approved' &&
    row.approved_digest === row.digest;
  let previousDigestForPatch: string | null = row.previous_approved_digest;
  let previousAtForPatch: string | null = row.previous_approved_at;
  if (capturePreviousApproved) {
    const currentFiles = readSnapshotFiles(ctx.dataDir, pluginName);
    if (currentFiles && writeHistorySnapshot(ctx.dataDir, pluginName, row.digest, currentFiles)) {
      previousDigestForPatch = row.digest;
      previousAtForPatch = row.approved_at ?? nowIso;
    } else {
      previousDigestForPatch = null;
      previousAtForPatch = null;
    }
  }
  withImmediateTxIfNeeded(ctx.db, () => {
    const digestChanged = nextDigest !== row.digest;
    const approvalState = digestChanged ? 'pending' : row.approval_state;
    const status: PluginComponentStatus = digestChanged
      ? row.enabled === 1
        ? 'needs_approval'
        : 'disabled'
      : (row.status as PluginComponentStatus);
    ctx.db
      .prepare(
        `UPDATE plugin_components SET config_json = ?, digest = ?, approval_state = ?,
           approved_digest = ?, approved_at = ?, status = ?,
           previous_approved_digest = ?, previous_approved_at = ?,
           consecutive_failures = CASE WHEN ? THEN 0 ELSE consecutive_failures END,
           trial_status = CASE WHEN ? THEN NULL ELSE trial_status END,
           trial_result_json = CASE WHEN ? THEN '{}' ELSE trial_result_json END,
           updated_at = ?
         WHERE plugin_name = ? AND component_type = ? AND component_key = ?`,
      )
      .run(
        JSON.stringify(nextConfig),
        nextDigest,
        approvalState,
        digestChanged ? null : row.approved_digest,
        digestChanged ? null : row.approved_at,
        status,
        previousDigestForPatch,
        previousAtForPatch,
        digestChanged ? 1 : 0,
        digestChanged ? 1 : 0,
        digestChanged ? 1 : 0,
        nowIso,
        pluginName,
        row.component_type,
        row.component_key,
      );
    refreshPluginStatus(ctx.db, pluginName, nowIso);
    appendAuditLog(ctx.db, {
      actor,
      plane: 'capabilities',
      action: 'plugin.component.updated',
      targetRef: `${pluginName}/${row.component_key}`,
      metadata: {
        plugin_name: pluginName,
        component_key: row.component_key,
        changes: parsedPatch.data,
        digest_changed: digestChanged,
      },
      timestamp: nowIso,
    });
  });
  return requirePlugin(ctx, pluginName);
}

/** Records MCP runtime outcomes and auto-quarantines after 3 consecutive failures. */
export function recordMcpOutcome(
  ctx: PluginStoreContext,
  pluginName: string,
  componentKey: string,
  ok: boolean,
  errorSummary?: string | undefined,
  nowIso = new Date().toISOString(),
): void {
  recordRuntimeOutcome(ctx, 'mcp', componentKey, ok, errorSummary, nowIso, pluginName);
}

export function recordRuntimeOutcome(
  ctx: PluginStoreContext,
  componentType: 'skill' | 'mcp',
  componentKey: string,
  ok: boolean,
  errorSummary: string | undefined,
  nowIso: string,
  pluginName?: string | undefined,
): void {
  const rows = (componentType === 'skill'
    ? ctx.db
        .prepare(
          `SELECT c.*, p.source_type
             FROM plugin_components c JOIN plugins p ON p.name = c.plugin_name
             WHERE c.component_type = 'skill' AND c.component_key = ?
             ORDER BY p.source_type = 'builtin' DESC LIMIT 1`,
        )
        .all(componentKey)
    : ctx.db
        .prepare(
          `SELECT c.*, p.source_type
             FROM plugin_components c JOIN plugins p ON p.name = c.plugin_name
             WHERE c.component_type = 'mcp' AND c.plugin_name = ? AND c.component_key = ?
             LIMIT 1`,
        )
        .all(pluginName ?? '', componentKey)) as unknown as Array<
    ComponentRow & {
      source_type: string;
    }
  >;
  const row = rows[0];
  if (!row) return;
  const usage = row.usage_count + 1;
  const success = row.success_count + (ok ? 1 : 0);
  const failure = row.failure_count + (ok ? 0 : 1);
  const score = success / usage;
  const consecutive = ok ? 0 : Number(row.consecutive_failures ?? 0) + 1;
  let status = row.status;
  let error: Record<string, unknown> | null = null;
  let enabled = row.enabled;
  let quarantineReason = row.quarantine_reason;
  let quarantinedByRuntime = false;
  if (
    !ok &&
    row.source_type !== 'builtin' &&
    row.vetting_status !== 'untrusted_quarantined' &&
    row.status !== 'invalid' &&
    row.status !== 'unsupported' &&
    consecutive >= PLUGIN_CONSECUTIVE_FAILURE_QUARANTINE_THRESHOLD
  ) {
    status = 'quarantined';
    enabled = 0;
    quarantineReason = 'consecutive_failures_3';
    quarantinedByRuntime = true;
    error = {
      reason: 'consecutive_failures_3',
      consecutive_failures: consecutive,
      ...(errorSummary ? { last_error: errorSummary.slice(0, 200) } : {}),
    };
  } else if (
    componentType === 'skill' &&
    row.source_type !== 'builtin' &&
    usage >= 5 &&
    score < 0.4
  ) {
    status = 'disabled';
    enabled = 0;
    error = { lifecycle_status: 'deprecated', reason: 'low_success_rate' };
  }
  withImmediateTxIfNeeded(ctx.db, () => {
    ctx.db
      .prepare(
        `UPDATE plugin_components
         SET usage_count = ?, success_count = ?, failure_count = ?,
             score = ?, last_used_at = ?, status = ?, enabled = ?,
             consecutive_failures = ?, quarantine_reason = ?,
             error_json = COALESCE(?, error_json), updated_at = ?
         WHERE plugin_name = ? AND component_type = ? AND component_key = ?`,
      )
      .run(
        usage,
        success,
        failure,
        score,
        nowIso,
        status,
        enabled,
        consecutive,
        quarantineReason,
        error ? JSON.stringify(error) : null,
        nowIso,
        row.plugin_name,
        row.component_type,
        row.component_key,
      );
    if (quarantinedByRuntime) {
      refreshPluginStatus(ctx.db, row.plugin_name, nowIso);
      appendAuditLog(ctx.db, {
        actor: 'system:plugin-runtime',
        plane: 'capabilities',
        action: 'plugin.component.quarantined',
        targetRef: `${row.plugin_name}/${row.component_key}`,
        metadata: {
          plugin_name: row.plugin_name,
          component_type: row.component_type,
          component_key: row.component_key,
          failure_count: consecutive,
          reason: 'consecutive_failures_3',
          ...(errorSummary ? { last_error: errorSummary.slice(0, 200) } : {}),
        },
        timestamp: nowIso,
      });
      appendEventLog(ctx.db, {
        eventType: 'settings.updated',
        entityType: 'plugin_component',
        entityId: `${row.plugin_name}:${row.component_key}`,
        payload: {
          plugin_name: row.plugin_name,
          component_key: row.component_key,
          status: 'quarantined',
          quarantine_reason: 'consecutive_failures_3',
        },
        createdAt: nowIso,
      });
    } else if (status !== row.status && status === 'disabled' && componentType === 'skill') {
      refreshPluginStatus(ctx.db, row.plugin_name, nowIso);
      appendEventLog(ctx.db, {
        eventType: 'skill.updated',
        entityType: 'skill',
        entityId: componentKey,
        payload: { slug: componentKey, status: 'deprecated', reason: 'low_success_rate' },
        createdAt: nowIso,
      });
      appendAuditLog(ctx.db, {
        actor: 'system:skill_steward',
        plane: 'steward',
        action: 'skill.deprecated',
        targetRef: componentKey,
        metadata: { reason: 'low_success_rate' },
        timestamp: nowIso,
      });
    }
  });
}

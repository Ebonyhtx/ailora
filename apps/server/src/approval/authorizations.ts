import type { DatabaseSync } from 'node:sqlite';
import {
  AuthorizationEntrySchema,
  formatApprovalDestinationLabel,
  type AuthorizationEntry,
  type AuthorizationKind,
  type AuthorizationRevokeResult,
} from '@ailora/protocol';
import { AiloraError } from '@ailora/protocol';
import { BrowserSessionGrantStore, PreapprovalStore } from './preapproval.js';

const PAYMENT_PREAPPROVAL_RE =
  /(?:payment|pay_|purchase|transfer_funds|charge_card|create_order|checkout|billing|subscribe|cancel_subscription)/i;

function isOwnWorkspaceScope(connector: string, destination: string): boolean {
  return connector.trim().toLowerCase() === 'sandbox' && destination.trim().startsWith('tasks/');
}

function destinationLabels(
  useCase: string,
  destination: string,
): {
  destination_label_zh: string;
  destination_label_en: string;
} {
  return {
    destination_label_zh: formatApprovalDestinationLabel(useCase, destination, 'zh'),
    destination_label_en: formatApprovalDestinationLabel(useCase, destination, 'en'),
  };
}

/**
 * ADR-0053 unified authorization projection. Reads the existing grant tables without
 * changing their storage, filters out internal/default-allowed and payment-range rows that
 * are not user-facing capability switches, and normalizes expiry/remaining-action facts.
 */
export function listActiveAuthorizations(
  db: DatabaseSync,
  options: { readonly nowMs?: number | undefined } = {},
): readonly AuthorizationEntry[] {
  const nowMs = options.nowMs ?? Date.now();
  const entries: AuthorizationEntry[] = [];

  const capabilityRows = db
    .prepare('SELECT * FROM capability_grants WHERE revoked_at IS NULL ORDER BY created_at DESC')
    .all() as Array<{
    id: string;
    connector: string;
    destination: string;
    use_case: string;
    created_at: string;
    use_count: number;
  }>;
  for (const row of capabilityRows) {
    if (isOwnWorkspaceScope(row.connector, row.destination)) continue;
    entries.push(
      AuthorizationEntrySchema.parse({
        id: row.id,
        kind: 'capability_grant',
        connector: row.connector,
        destination: row.destination,
        ...destinationLabels(row.use_case, row.destination),
        use_case: row.use_case,
        expires_at: null,
        max_actions: null,
        used_count: row.use_count ?? 0,
        remaining_actions: null,
        routine_id: null,
        run_id: null,
        site: null,
        action_class: null,
        created_at: row.created_at,
      }),
    );
  }

  const preapprovalRows = db
    .prepare(
      'SELECT * FROM approval_preapprovals WHERE revoked_at IS NULL ORDER BY created_at DESC',
    )
    .all() as Array<{
    id: string;
    connector: string;
    destination: string;
    use_case: string;
    merchant: string | null;
    max_amount_usd: number | null;
    expires_at: string;
    routine_id: string | null;
    max_actions: number | null;
    used_count: number | null;
    created_at: string;
  }>;
  for (const row of preapprovalRows) {
    if (isOwnWorkspaceScope(row.connector, row.destination)) continue;
    if (row.merchant != null || row.max_amount_usd != null) continue;
    if (PAYMENT_PREAPPROVAL_RE.test(row.use_case)) continue;
    const expiresMs = Date.parse(row.expires_at);
    if (!Number.isFinite(expiresMs) || expiresMs <= nowMs) continue;
    const maxActions = row.max_actions ?? null;
    const usedCount = row.used_count ?? 0;
    if (maxActions !== null && usedCount >= maxActions) continue;
    entries.push(
      AuthorizationEntrySchema.parse({
        id: row.id,
        kind: 'preapproval',
        connector: row.connector,
        destination: row.destination,
        ...destinationLabels(row.use_case, row.destination),
        use_case: row.use_case,
        expires_at: row.expires_at,
        max_actions: maxActions,
        used_count: usedCount,
        remaining_actions: maxActions === null ? null : Math.max(0, maxActions - usedCount),
        routine_id: row.routine_id ?? null,
        run_id: null,
        site: null,
        action_class: null,
        created_at: row.created_at,
      }),
    );
  }

  const sessionGrants = new BrowserSessionGrantStore(db).listActive();
  for (const grant of sessionGrants) {
    const useCase = grant.action_class === 'click' ? 'browser_click' : 'browser_type';
    entries.push(
      AuthorizationEntrySchema.parse({
        id: grant.id,
        kind: 'browser_session_grant',
        connector: 'browser',
        destination: grant.site,
        ...destinationLabels(useCase, grant.site),
        use_case: useCase,
        expires_at: null,
        max_actions: null,
        used_count: null,
        remaining_actions: null,
        routine_id: null,
        run_id: grant.run_id,
        site: grant.site,
        action_class: grant.action_class,
        created_at: grant.created_at,
      }),
    );
  }

  return entries.sort((a, b) => b.created_at.localeCompare(a.created_at));
}

/**
 * Unified revoke entry point over all authorization tables. Each underlying store keeps its
 * own audit/event semantics and red-line checks.
 */
export function revokeAuthorization(input: {
  readonly db: DatabaseSync;
  readonly id: string;
  readonly actor: string;
  readonly nowMs?: number | undefined;
}): AuthorizationRevokeResult {
  const nowMs = input.nowMs ?? Date.now();
  const id = input.id.trim();
  if (!id) throw new AiloraError('ERR_VALIDATION', 'Authorization id is required');
  const store = new PreapprovalStore(input.db);
  const capability = input.db
    .prepare('SELECT id FROM capability_grants WHERE id = ? LIMIT 1')
    .get(id) as { id: string } | undefined;
  if (capability) {
    const updated = store.revokeCapabilityGrant(id, input.actor, nowMs);
    return {
      ok: true,
      id,
      kind: 'capability_grant' satisfies AuthorizationKind,
      revoked_at: updated.revoked_at ?? new Date(nowMs).toISOString(),
    };
  }
  const preapproval = input.db
    .prepare('SELECT id FROM approval_preapprovals WHERE id = ? LIMIT 1')
    .get(id) as { id: string } | undefined;
  if (preapproval) {
    const updated = store.revoke(id, input.actor, nowMs);
    return {
      ok: true,
      id,
      kind: 'preapproval' satisfies AuthorizationKind,
      revoked_at: updated.revoked_at ?? new Date(nowMs).toISOString(),
    };
  }
  const session = input.db
    .prepare('SELECT id FROM browser_session_grants WHERE id = ? LIMIT 1')
    .get(id) as { id: string } | undefined;
  if (session) {
    const updated = new BrowserSessionGrantStore(input.db).revoke(id, input.actor, nowMs);
    return {
      ok: true,
      id,
      kind: 'browser_session_grant' satisfies AuthorizationKind,
      revoked_at: updated.revoked_at ?? new Date(nowMs).toISOString(),
    };
  }
  throw new AiloraError('ERR_NOT_FOUND', `Authorization "${id}" not found`);
}

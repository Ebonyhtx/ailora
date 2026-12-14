import type { DatabaseSync } from 'node:sqlite';
import {
  AiloraError,
  ConnectorPolicyUpsertSchema,
  type ConnectorPolicy,
  type ConnectorPolicyMode,
} from '@ailora/protocol';
import { appendAuditLog, appendEventLog, withImmediateTx } from '../db/index.js';

const CONNECTOR_RE = /^[a-z0-9][a-z0-9:_.-]{1,79}$/;

/**
 * User-facing capability boundaries that actually drive runtime tools.
 * `external_message` and `payment_and_delete` are non-negotiable safety red lines.
 */
export interface ApprovalPolicyState {
  readonly web_fetch: 'auto' | 'ask';
  readonly external_message: 'always_ask';
  readonly payment_and_delete: 'always_once';
}

export const DEFAULT_APPROVAL_POLICY: ApprovalPolicyState = {
  web_fetch: 'auto',
  external_message: 'always_ask',
  payment_and_delete: 'always_once',
};

export function loadApprovalPolicy(db: DatabaseSync): ApprovalPolicyState {
  const row = db.prepare("SELECT value FROM system_meta WHERE key = 'approval_policy_v1'").get() as
    { value: string } | undefined;
  if (!row) return DEFAULT_APPROVAL_POLICY;
  try {
    const parsed = JSON.parse(row.value) as { web_fetch?: string };
    return {
      web_fetch: parsed.web_fetch === 'ask' ? 'ask' : 'auto',
      external_message: 'always_ask',
      payment_and_delete: 'always_once',
    };
  } catch {
    return DEFAULT_APPROVAL_POLICY;
  }
}

export function isWebFetchAllowed(db: DatabaseSync): boolean {
  return loadApprovalPolicy(db).web_fetch === 'auto';
}

interface ConnectorPolicyRow {
  connector: string;
  mode: ConnectorPolicyMode;
  updated_by: string;
  updated_at: string;
}

/**
 * Connector Allow / Ask / Deny policy store (`ADR-0023` hardening).
 * Defaults to `ask`; safety red lines (payments, irreversible deletes, external sends)
 * remain approval-gated even when a connector is set to `allow`.
 */
export class ConnectorPolicyStore {
  constructor(private readonly db: DatabaseSync) {}

  get(connector: string): ConnectorPolicyMode {
    const clean = connector.trim().toLowerCase();
    const row = this.db
      .prepare('SELECT mode FROM connector_policies WHERE connector = ?')
      .get(clean) as { mode: ConnectorPolicyMode } | undefined;
    return row?.mode ?? 'ask';
  }

  getRecord(connector: string): ConnectorPolicy {
    const clean = connector.trim().toLowerCase();
    this.assertConnectorName(clean);
    const row = this.db
      .prepare(
        'SELECT connector, mode, updated_by, updated_at FROM connector_policies WHERE connector = ?',
      )
      .get(clean) as ConnectorPolicyRow | undefined;
    if (row) return row;
    return {
      connector: clean,
      mode: 'ask',
      updated_by: 'system:default',
      updated_at: new Date(0).toISOString(),
    };
  }

  list(): readonly ConnectorPolicy[] {
    return this.db
      .prepare(
        'SELECT connector, mode, updated_by, updated_at FROM connector_policies ORDER BY connector ASC',
      )
      .all() as unknown as ConnectorPolicy[];
  }

  set(
    connector: string,
    rawInput: { readonly mode: ConnectorPolicyMode },
    actor: string,
    nowIso = new Date().toISOString(),
  ): ConnectorPolicy {
    const clean = connector.trim().toLowerCase();
    this.assertConnectorName(clean);
    const parsed = ConnectorPolicyUpsertSchema.safeParse(rawInput);
    if (!parsed.success) {
      throw new AiloraError('ERR_VALIDATION', 'Invalid connector policy mode', {
        details: { issues: parsed.error.issues },
      });
    }
    return withImmediateTx(this.db, () => {
      this.db
        .prepare(
          `INSERT INTO connector_policies (connector, mode, updated_by, updated_at)
           VALUES (?, ?, ?, ?)
           ON CONFLICT(connector) DO UPDATE SET
             mode = excluded.mode, updated_by = excluded.updated_by, updated_at = excluded.updated_at`,
        )
        .run(clean, parsed.data.mode, actor, nowIso);
      appendAuditLog(this.db, {
        actor,
        plane: 'approval',
        action: 'connector.policy.updated',
        targetRef: clean,
        metadata: { mode: parsed.data.mode },
        timestamp: nowIso,
      });
      appendEventLog(this.db, {
        eventType: 'settings.updated',
        entityType: 'connector_policy',
        entityId: clean,
        payload: { connector: clean, mode: parsed.data.mode },
        createdAt: nowIso,
      });
      return {
        connector: clean,
        mode: parsed.data.mode,
        updated_by: actor,
        updated_at: nowIso,
      };
    });
  }

  assertNotDenied(connector: string): ConnectorPolicyMode {
    const mode = this.get(connector);
    if (mode === 'deny') {
      throw new AiloraError(
        'ERR_APPROVAL_DENIED',
        `Connector "${connector}" is disabled by Allow/Ask/Deny policy (deny)`,
        { details: { connector, policy: mode } },
      );
    }
    return mode;
  }

  private assertConnectorName(clean: string): void {
    if (!CONNECTOR_RE.test(clean)) {
      throw new AiloraError('ERR_VALIDATION', `Invalid connector name "${clean}"`);
    }
  }
}

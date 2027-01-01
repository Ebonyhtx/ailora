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

/**
 * ADR-0124 WS3: Public read-only `web_fetch` is always auto-allowed at runtime (ignoring any
 * legacy `web_fetch: 'ask'` stored in `system_meta.approval_policy_v1` or restored backups),
 * while SSRF/private-network blocking, authentication/login-state isolation, `browser='deny'`,
 * `permission_mode='ask'`, `inbound_email` taint isolation, `external_message`, and
 * `payment_and_delete` remain strictly enforced.
 */
export function loadApprovalPolicy(_db: DatabaseSync): ApprovalPolicyState {
  void _db;
  return DEFAULT_APPROVAL_POLICY;
}

export function isWebFetchAllowed(db: DatabaseSync): boolean {
  return loadApprovalPolicy(db).web_fetch === 'auto';
}

export interface PolicyGatedLinkCheckResult {
  readonly ok: boolean;
  readonly status?: number;
  readonly unavailable?: boolean;
  readonly error?: string;
}

/**
 * Watch link checking shares the `web_fetch` approval policy with every other outbound HTTP
 * surface: when the policy is `ask`, no request is made and the check reports unavailable.
 */
export function createPolicyGatedLinkChecker(
  db: DatabaseSync,
  request: (url: string, abortSignal: AbortSignal) => Promise<{ readonly status: number }>,
): (url: string) => Promise<PolicyGatedLinkCheckResult> {
  return async (url: string): Promise<PolicyGatedLinkCheckResult> => {
    if (!isWebFetchAllowed(db)) {
      return {
        ok: false,
        unavailable: true,
        error: 'web_fetch_policy_requires_approval',
      };
    }
    try {
      const response = await request(url, AbortSignal.timeout(4_000));
      return { ok: response.status < 400, status: response.status };
    } catch (err) {
      const message = err instanceof Error ? err.message : 'link_unreachable';
      const timeout =
        /timeout|abort/i.test(err instanceof Error ? err.name : '') ||
        /timeout|abort|timed out/i.test(message);
      return timeout
        ? { ok: false, unavailable: true, error: message.slice(0, 120) }
        : { ok: false, error: message.slice(0, 120) };
    }
  };
}

/**
 * ADR-0053 connector policy honesty:
 * - `browser` is the only connector whose allow/ask/deny tri-state changes runtime behavior
 *   (ADR-0046 benign click/type vs send/delete/payment red lines).
 * - Every other connector (HTTP, MCP, sandbox, email, github, ...) only has a `deny` gate;
 *   legacy `allow`/`ask` values read back as the default action-gated mode `ask`.
 */
export function effectiveConnectorPolicyMode(
  connector: string,
  mode: ConnectorPolicyMode,
): ConnectorPolicyMode {
  if (connector.trim().toLowerCase() === 'browser') return mode;
  return mode === 'deny' ? 'deny' : 'ask';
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
    return effectiveConnectorPolicyMode(clean, row?.mode ?? 'ask');
  }

  getRecord(connector: string): ConnectorPolicy {
    const clean = connector.trim().toLowerCase();
    this.assertConnectorName(clean);
    const row = this.db
      .prepare(
        'SELECT connector, mode, updated_by, updated_at FROM connector_policies WHERE connector = ?',
      )
      .get(clean) as ConnectorPolicyRow | undefined;
    if (row) {
      return { ...row, mode: effectiveConnectorPolicyMode(clean, row.mode) };
    }
    return {
      connector: clean,
      mode: 'ask',
      updated_by: 'system:default',
      updated_at: new Date(0).toISOString(),
    };
  }

  list(): readonly ConnectorPolicy[] {
    const rows = this.db
      .prepare(
        'SELECT connector, mode, updated_by, updated_at FROM connector_policies ORDER BY connector ASC',
      )
      .all() as unknown as ConnectorPolicyRow[];
    return rows.map((row) => ({
      ...row,
      mode: effectiveConnectorPolicyMode(row.connector, row.mode),
    }));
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
    if (clean !== 'browser' && parsed.data.mode !== 'deny') {
      throw new AiloraError(
        'ERR_VALIDATION',
        `Connector "${clean}" only supports the deny policy; allow/ask do not change runtime authorization`,
        { details: { connector: clean, supported_modes: ['deny'] } },
      );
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

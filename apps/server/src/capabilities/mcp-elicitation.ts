import { randomUUID } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import { AiloraError, type InterruptSpec } from '@ailora/protocol';
import { writeApprovalCardInTx, type ApprovalGate } from '../approval/index.js';
import {
  elicitationContentHandle,
  validateElicitationContent,
  type ElicitationProjection,
} from '../config/mcp-elicitation.js';
import type { SealedVault } from '../vault/index.js';
import type { McpElicitationDecision } from './mcp-client.js';

export interface McpElicitationCallbackInput {
  readonly serverId: string;
  readonly serverName: string;
  readonly pluginName: string;
  readonly componentKey: string;
  readonly toolName: string;
  readonly message: string;
  readonly mode: ElicitationProjection['mode'];
  readonly url?: string | undefined;
  readonly elicitationId?: string | undefined;
  readonly requestedSchema: ElicitationProjection['requestedSchema'];
  readonly projection: ElicitationProjection;
  readonly fingerprint: string;
  readonly retrySafe: boolean;
  readonly elicitationPolicy: 'deny' | 'approval_gated';
  readonly interrupt: InterruptSpec;
  readonly runId: string;
  readonly threadId?: string | undefined;
  readonly routineId?: string | undefined;
  readonly approvalId?: string | undefined;
}

export interface DurableElicitationContextRow {
  readonly approval_id: string;
  readonly plugin_name: string;
  readonly component_key: string;
  readonly server_id: string;
  readonly tool_name: string;
  readonly elicitation_fingerprint: string;
  readonly mode: string | null;
  readonly url: string | null;
  readonly requested_schema_json: string;
  readonly message: string;
  readonly content_handle: string | null;
  readonly consumed_at: string | null;
}

/**
 * ADR-0063 durable suspend–approve–retry decider. Injected by main.ts as the real
 * `elicitationDecision` callback. Never blocks waiting for a user: approved content is
 * consumed from the vault exactly once; otherwise a pending approval + card is created.
 */
export function createDurableMcpElicitationDecider(options: {
  readonly db: DatabaseSync;
  readonly vault: SealedVault;
  readonly approvalGate: ApprovalGate;
}): (input: McpElicitationCallbackInput) => Promise<McpElicitationDecision> {
  const { db, vault, approvalGate } = options;
  return async (input) => {
    if (input.elicitationPolicy === 'deny') {
      throw new AiloraError(
        'ERR_APPROVAL_DENIED',
        `MCP server "${input.serverId}" elicitation blocked by policy ("deny")`,
      );
    }
    if (!input.retrySafe) {
      throw new AiloraError(
        'ERR_APPROVAL_DENIED',
        'elicitation retry unsupported for this MCP tool',
        {
          details: {
            reason: 'elicitation_retry_unsupported',
            tool_name: input.toolName,
            server_id: input.serverId,
            component_key: input.componentKey,
            retryable: false,
          },
        },
      );
    }

    const nowMs = Date.now();
    const nowIso = new Date(nowMs).toISOString();
    const approvedRows = db
      .prepare(
        `SELECT ec.*, a.status AS approval_status, a.run_id AS approval_run_id,
                a.expires_at AS approval_expires_at
         FROM approval_elicitation_context ec
         JOIN approvals a ON a.id = ec.approval_id
         WHERE ec.plugin_name = ? AND ec.component_key = ? AND ec.server_id = ?
           AND ec.tool_name = ? AND ec.elicitation_fingerprint = ?
           AND ec.consumed_at IS NULL AND a.run_id = ?
         ORDER BY ec.created_at DESC LIMIT 32`,
      )
      .all(
        input.pluginName,
        input.componentKey,
        input.serverId,
        input.toolName,
        input.fingerprint,
        input.runId,
      ) as unknown as Array<
      DurableElicitationContextRow & {
        approval_status: string;
        approval_run_id: string;
        approval_expires_at: string | null;
      }
    >;

    for (const row of approvedRows) {
      if (row.approval_status === 'approved' && row.approval_run_id === input.runId) {
        const handle = row.content_handle ?? elicitationContentHandle(row.approval_id);
        if (row.approval_expires_at && nowMs >= Date.parse(row.approval_expires_at)) {
          let expired = false;
          approvalGate.transaction(() => {
            const fresh = db
              .prepare(
                `SELECT ec.consumed_at, a.status AS approval_status,
                        a.expires_at AS approval_expires_at
                 FROM approval_elicitation_context ec
                 JOIN approvals a ON a.id = ec.approval_id
                 WHERE ec.approval_id = ?`,
              )
              .get(row.approval_id) as
              | {
                  consumed_at: string | null;
                  approval_status: string;
                  approval_expires_at: string | null;
                }
              | undefined;
            if (!fresh || fresh.consumed_at !== null || fresh.approval_status !== 'approved') {
              return;
            }
            if (fresh.approval_expires_at && nowMs >= Date.parse(fresh.approval_expires_at)) {
              approvalGate.expireApproval(row.approval_id, 'system:mcp-elicitation', nowMs);
              db.prepare(
                `UPDATE approval_elicitation_context
                 SET consumed_at = COALESCE(consumed_at, ?), updated_at = ?
                 WHERE approval_id = ?`,
              ).run(nowIso, nowIso, row.approval_id);
              expired = true;
            }
          });
          if (expired) {
            let wiped = false;
            try {
              vault.deleteSecretForNamespace(handle, 'mcp');
              wiped = true;
            } catch {
              // Keep content_handle so maintenance can retry deleting the one-time secret.
            }
            if (wiped) {
              try {
                db.prepare(
                  `UPDATE approval_elicitation_context
                   SET content_handle = NULL, updated_at = ?
                   WHERE approval_id = ? AND content_handle = ?`,
                ).run(nowIso, row.approval_id, handle);
              } catch {
                // Best-effort pointer cleanup; consumed_at already blocks replay.
              }
            }
            throw new AiloraError(
              'ERR_APPROVAL_EXPIRED',
              `Approval "${row.approval_id}" has expired`,
            );
          }
          continue;
        }

        let secret = '';
        try {
          secret = vault.getSecretForNamespace(handle, 'mcp');
        } catch (err) {
          if (err instanceof AiloraError && err.code === 'ERR_AUTH_FORBIDDEN') {
            throw err;
          }
          throw new AiloraError(
            'ERR_VAULT_LOCKED',
            'Approved elicitation content is unavailable (vault locked or consumed)',
            { cause: err },
          );
        }
        let parsedContent: unknown;
        let validationError: AiloraError | null = null;
        try {
          parsedContent = JSON.parse(secret) as unknown;
        } catch {
          validationError = new AiloraError(
            'ERR_APPROVAL_MISMATCH',
            'Approved elicitation content is malformed',
          );
        }
        let content: Record<string, unknown> | null = null;
        if (!validationError) {
          try {
            content = validateElicitationContent(input.projection, parsedContent);
          } catch (err) {
            validationError =
              err instanceof AiloraError
                ? err
                : new AiloraError(
                    'ERR_APPROVAL_MISMATCH',
                    'Approved elicitation content is invalid',
                  );
          }
        }

        let consumed = false;
        let expiredDuringConsume = false;
        approvalGate.transaction(() => {
          const fresh = db
            .prepare(
              `SELECT ec.consumed_at, a.status AS approval_status,
                      a.expires_at AS approval_expires_at
               FROM approval_elicitation_context ec
               JOIN approvals a ON a.id = ec.approval_id
               WHERE ec.approval_id = ?`,
            )
            .get(row.approval_id) as
            | {
                consumed_at: string | null;
                approval_status: string;
                approval_expires_at: string | null;
              }
            | undefined;
          if (!fresh || fresh.consumed_at !== null || fresh.approval_status !== 'approved') {
            return;
          }
          if (fresh.approval_expires_at && nowMs >= Date.parse(fresh.approval_expires_at)) {
            approvalGate.expireApproval(row.approval_id, 'system:mcp-elicitation', nowMs);
            db.prepare(
              `UPDATE approval_elicitation_context
               SET consumed_at = COALESCE(consumed_at, ?), updated_at = ?
               WHERE approval_id = ?`,
            ).run(nowIso, nowIso, row.approval_id);
            expiredDuringConsume = true;
            return;
          }
          const consumedRes = db
            .prepare(
              `UPDATE approval_elicitation_context
               SET consumed_at = ?, updated_at = ?
               WHERE approval_id = ? AND consumed_at IS NULL`,
            )
            .run(nowIso, nowIso, row.approval_id);
          if (Number(consumedRes.changes) !== 1) return;
          db.prepare(
            'UPDATE approvals SET consumed_at = COALESCE(consumed_at, ?) WHERE id = ?',
          ).run(nowIso, row.approval_id);
          consumed = true;
        });
        let wiped = false;
        try {
          vault.deleteSecretForNamespace(handle, 'mcp');
          wiped = true;
        } catch {
          // Keep the pointer for maintenance retry; consumed_at still blocks replay.
        }
        if (wiped) {
          try {
            db.prepare(
              `UPDATE approval_elicitation_context
               SET content_handle = NULL, updated_at = ?
               WHERE approval_id = ? AND content_handle = ?`,
            ).run(nowIso, row.approval_id, handle);
          } catch {
            // Best-effort pointer cleanup.
          }
        }
        if (expiredDuringConsume) {
          throw new AiloraError(
            'ERR_APPROVAL_EXPIRED',
            `Approval "${row.approval_id}" has expired`,
          );
        }
        if (!consumed) continue;
        if (validationError) throw validationError;
        return { action: 'accept', content: content ?? {} };
      }
      if (row.approval_status === 'denied' && row.approval_run_id === input.runId) {
        return { action: 'decline' };
      }
      if (row.approval_status === 'pending' && row.approval_run_id === input.runId) {
        if (row.approval_expires_at && Date.parse(row.approval_expires_at) <= nowMs) {
          approvalGate.transaction(() => {
            approvalGate.expireApproval(row.approval_id, 'system:mcp-elicitation', nowMs);
          });
          continue;
        }
        const approvalRow = db
          .prepare('SELECT card_message_id, expires_at FROM approvals WHERE id = ?')
          .get(row.approval_id) as
          { card_message_id: string; expires_at: string | null } | undefined;
        const elicitationPayload: Record<string, unknown> = {
          server_id: input.serverId,
          server_name: input.serverName,
          plugin_name: input.pluginName,
          component_key: input.componentKey,
          tool_name: input.toolName,
          message: input.message,
          mode: input.mode,
          url: input.url ?? null,
          requested_schema: input.requestedSchema,
          fingerprint: input.fingerprint,
          approval_id: row.approval_id,
          expires_at: approvalRow?.expires_at ?? null,
        };
        throw new AiloraError(
          'ERR_APPROVAL_REQUIRED',
          `MCP server "${input.serverName}" requested your input`,
          {
            details: {
              reason: 'mcp_elicitation',
              approval_request: {
                ...(input.interrupt.approval_request ?? {
                  connector: `mcp:${input.serverId}`,
                  destination: input.serverId,
                  use_case: 'mcp_elicitation',
                  impact_summary: input.message.slice(0, 500),
                  risk_tier: 'high',
                  allowed_scopes: ['once'],
                }),
                precreated_approval_id: row.approval_id,
                precreated_card_message_id: approvalRow?.card_message_id ?? '',
                elicitation: elicitationPayload,
              },
              elicitation: elicitationPayload,
            },
          },
        );
      }
    }

    // No prior approval context -> create a durable pending approval + card + context atomically.
    let threadId = input.threadId;
    if (!threadId) {
      const run = db.prepare('SELECT thread_id FROM runs WHERE id = ?').get(input.runId) as
        { thread_id: string } | undefined;
      threadId = run?.thread_id ?? 'thread_main';
    }
    const cardMessageId = `msg_${randomUUID()}`;
    const request = input.interrupt.approval_request;
    if (!request) {
      throw new AiloraError('ERR_VALIDATION', 'Elicitation approval request is missing');
    }
    const { created, elicitationPayload } = approvalGate.transaction(() => {
      if (input.runId === `main_${threadId}`) {
        const existingAnchor = db.prepare('SELECT 1 FROM runs WHERE id = ?').get(input.runId);
        if (!existingAnchor) {
          const nowIso = new Date().toISOString();
          db.prepare(
            `INSERT OR IGNORE INTO runs (
               id, thread_id, idempotency_key, trace_id, title, mode, status,
               created_at, updated_at, completed_at, worker_role, agent_role, lane
             ) VALUES (?, ?, ?, ?, 'Main thread approvals', 'react', 'completed', ?, ?, ?, 'main_approval_anchor', 'worker', 'interactive')`,
          ).run(
            input.runId,
            threadId,
            `main_approval_anchor:${threadId}`,
            `mcp_elicitation_${randomUUID()}`,
            nowIso,
            nowIso,
            nowIso,
          );
        }
      }
      const created = approvalGate.createPendingApproval({
        runId: input.runId,
        cardMessageId,
        connector: request.connector,
        destination: request.destination,
        useCase: 'mcp_elicitation',
        impactSummary: input.message.slice(0, 500),
        riskTier: 'high',
        scope: 'once',
      });
      const payload: Record<string, unknown> = {
        server_id: input.serverId,
        server_name: input.serverName,
        plugin_name: input.pluginName,
        component_key: input.componentKey,
        tool_name: input.toolName,
        message: input.message,
        mode: input.mode,
        url: input.url ?? null,
        requested_schema: input.requestedSchema,
        fingerprint: input.fingerprint,
        approval_id: created.id,
        expires_at: created.expires_at,
      };
      writeApprovalCardInTx(db, {
        threadId,
        runId: input.runId,
        cardMessageId,
        approvalId: created.id,
        title: '外部工具请求补充信息',
        prompt: input.message.slice(0, 500),
        connector: request.connector,
        destination: request.destination,
        riskTier: 'high',
        scope: 'once',
        expiresAt: created.expires_at,
        useCase: 'mcp_elicitation',
        elicitation: payload,
      });
      db.prepare(
        `INSERT INTO approval_elicitation_context (
           approval_id, plugin_name, component_key, server_id, tool_name,
           elicitation_fingerprint, mode, url, requested_schema_json, message,
           content_handle, consumed_at, created_at, updated_at
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, NULL, ?, ?)`,
      ).run(
        created.id,
        input.pluginName,
        input.componentKey,
        input.serverId,
        input.toolName,
        input.fingerprint,
        input.mode,
        input.url ?? null,
        JSON.stringify(input.requestedSchema),
        input.message.slice(0, 2000),
        nowIso,
        nowIso,
      );
      return { created, elicitationPayload: payload };
    });
    throw new AiloraError(
      'ERR_APPROVAL_REQUIRED',
      `MCP server "${input.serverName}" requested your input`,
      {
        details: {
          reason: 'mcp_elicitation',
          approval_request: {
            ...request,
            precreated_approval_id: created.id,
            precreated_card_message_id: cardMessageId,
            elicitation: elicitationPayload,
          },
          elicitation: elicitationPayload,
        },
      },
    );
  };
}

/**
 * Deletes abandoned one-time elicitation vault handles whose approval is expired/denied/revoked,
 * whose run reached a terminal status, whose approval row is gone, or whose context was consumed.
 * Content handles stay in the database until deletion succeeds so transient vault failures retry.
 */
export function purgeOrphanedElicitationSecrets(options: {
  readonly db: DatabaseSync;
  readonly approvalGate: ApprovalGate;
  readonly deleteSecret: (handle: string) => boolean | void;
  /** Optional vault handle inventory used to sweep orphans whose context rows are already gone. */
  readonly listSecrets?: (() => readonly string[]) | undefined;
  readonly nowMs?: number | undefined;
}): number {
  const { db, approvalGate } = options;
  const nowMs = options.nowMs ?? Date.now();
  const nowIso = new Date(nowMs).toISOString();
  const ELICITATION_HANDLE_PREFIX = 'cred://mcp-elicitation-';
  const rows = db
    .prepare(
      `SELECT ec.approval_id, ec.content_handle, ec.consumed_at, a.status AS approval_status,
              a.expires_at AS approval_expires_at, r.status AS run_status,
              r.worker_role AS run_worker_role
       FROM approval_elicitation_context ec
       LEFT JOIN approvals a ON a.id = ec.approval_id
       LEFT JOIN runs r ON r.id = a.run_id
       WHERE ec.content_handle IS NOT NULL`,
    )
    .all() as Array<{
    approval_id: string;
    content_handle: string;
    consumed_at: string | null;
    approval_status: string | null;
    approval_expires_at: string | null;
    run_status: string | null;
    run_worker_role: string | null;
  }>;
  const candidates = new Map<string, string>();
  approvalGate.transaction(() => {
    for (const row of rows) {
      const expired =
        row.approval_expires_at !== null && nowMs >= Date.parse(row.approval_expires_at);
      const terminalRun =
        row.run_status !== null &&
        row.run_worker_role !== 'main_approval_anchor' &&
        ['completed', 'failed', 'cancelled'].includes(row.run_status);
      const deadApproval =
        row.approval_status === null ||
        ['expired', 'denied', 'revoked'].includes(row.approval_status);
      const dead = row.consumed_at !== null || expired || terminalRun || deadApproval;
      if (!dead) continue;
      if (row.consumed_at === null) {
        db.prepare(
          `UPDATE approval_elicitation_context
           SET consumed_at = COALESCE(consumed_at, ?), updated_at = ?
           WHERE approval_id = ?`,
        ).run(nowIso, nowIso, row.approval_id);
      }
      candidates.set(row.content_handle, row.approval_id);
    }
  });

  if (options.listSecrets) {
    let handles: readonly string[] = [];
    try {
      handles = options.listSecrets();
    } catch {
      handles = [];
    }
    const checkContext = db.prepare(
      `SELECT ec.consumed_at, ec.content_handle, a.status AS approval_status,
              a.expires_at AS approval_expires_at, r.status AS run_status,
              r.worker_role AS run_worker_role
       FROM approval_elicitation_context ec
       LEFT JOIN approvals a ON a.id = ec.approval_id
       LEFT JOIN runs r ON r.id = a.run_id
       WHERE ec.approval_id = ?`,
    );
    for (const handle of handles) {
      if (!handle.startsWith(ELICITATION_HANDLE_PREFIX)) continue;
      if (candidates.has(handle)) continue;
      const approvalId = handle.slice(ELICITATION_HANDLE_PREFIX.length);
      const context = checkContext.get(approvalId) as
        | {
            consumed_at: string | null;
            content_handle: string | null;
            approval_status: string | null;
            approval_expires_at: string | null;
            run_status: string | null;
            run_worker_role: string | null;
          }
        | undefined;
      const expired =
        context?.approval_expires_at != null && nowMs >= Date.parse(context.approval_expires_at);
      const terminalRun =
        context?.run_status != null &&
        context.run_worker_role !== 'main_approval_anchor' &&
        ['completed', 'failed', 'cancelled'].includes(context.run_status);
      const live =
        context !== undefined &&
        context.consumed_at === null &&
        (context.approval_status === 'approved' || context.approval_status === 'pending') &&
        !expired &&
        !terminalRun &&
        (context.content_handle === null || context.content_handle === handle);
      if (live) continue;
      candidates.set(handle, approvalId);
    }
  }

  let purged = 0;
  const clearPointer = db.prepare(
    'UPDATE approval_elicitation_context SET content_handle = NULL, updated_at = ? WHERE content_handle = ?',
  );
  for (const handle of candidates.keys()) {
    try {
      options.deleteSecret(handle);
      try {
        clearPointer.run(nowIso, handle);
      } catch {
        // Handle deletion succeeded even if clearing the pointer needs a later sweep.
      }
      purged += 1;
    } catch {
      // Retain the content_handle pointer so the next maintenance pass retries deletion.
    }
  }
  return purged;
}

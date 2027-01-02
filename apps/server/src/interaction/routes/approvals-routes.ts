import { randomUUID } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import { Hono } from 'hono';
import { z } from 'zod';
import {
  AiloraError,
  ApprovalActionDetailSchema,
  PluginHookIsolationNoticeSchema,
  PluginSuggestedPermissionsSchema,
  formatApprovalDestinationLabel,
  safeJsonParse,
  wrapUntrustedExternalContent,
  type ApprovalActionDetail,
} from '@ailora/protocol';
import {
  buildLegacyRememberGrant,
  projectApprovalProvenance,
  enrichCheckpointRecordForDisplay,
  loadApprovalPolicy,
  parseApprovalActionContext,
  parseApprovalOffers,
  parsePaymentRequestJson,
  projectApprovalActionSummary,
  rowToCheckpointRecord,
  type ApprovalPolicyState,
  type LegacyRememberMode,
} from '../../approval/index.js';
import {
  elicitationContentHandle,
  projectionFromStoredContext,
  validateElicitationContent,
} from '../../config/mcp-elicitation.js';
import {
  appendAuditLog,
  appendEventLog,
  onImmediateTxRollback,
  withImmediateTx,
} from '../../db/index.js';
import { enqueueSteer, parseRunRecoveryState } from '../../orchestrator/index.js';
import { applyTrashReminderDecision } from '../../steward/index.js';
import {
  cancelPendingElicitationApproval,
  cleanupElicitationSecretForApproval,
  decidePluginSetupCard,
  dismissExpiredApproval,
  reissueExpiredApproval,
} from '../approval-lifecycle.js';
import {
  parseJsonRequest,
  friendlyConnectorLabel,
  type HonoEnv,
  type InteractionRouteDeps,
} from './shared.js';

const ApprovalDecideRouteSchema = z
  .object({
    decision: z.enum(['approve', 'deny', 'approved', 'denied', 'changes_requested']),
    comment: z.string().max(4000).optional(),
    scope: z.enum(['once']).optional(),
    decided_by_device_id: z.string().min(1).max(128).optional(),
    remember_offer_id: z.string().min(1).max(128).optional(),
    /** Legacy compatibility flags; mapped server-side to typed grants, never client scope. */
    remember_for_routine: z.boolean().optional(),
    remember_scope: z.boolean().optional(),
    remember_browser_session: z.boolean().optional(),
    elicitation_content: z.record(z.string(), z.unknown()).optional(),
  })
  .strict();

const CardResolveSchema = z
  .object({
    selected_value: z.string().max(500).optional(),
    selected_label: z.string().max(500).optional(),
    answers: z.record(z.string(), z.unknown()).optional(),
    status: z.enum(['approved', 'denied', 'answered']).default('answered'),
  })
  .strict();

const ApprovalPolicyPatchSchema = z
  .object({
    web_fetch: z.enum(['auto', 'ask']).optional(),
    external_message: z.literal('always_ask').optional(),
    payment_and_delete: z.literal('always_once').optional(),
  })
  .strict();

function approvalDetailFromContext(
  raw: string | null | undefined,
): ApprovalActionDetail | undefined {
  const parsed = ApprovalActionDetailSchema.safeParse(parseApprovalActionContext(raw));
  return parsed.success ? parsed.data : undefined;
}

/**
 * Resolves any open attention_queue rows linked to an approval once it reaches a terminal
 * decision/expiry/revocation, executing inside the caller's SQLite transaction so no dangling
 * unread reminder survives after the approval is handled.
 */
function resolveApprovalAttentionInTx(
  db: DatabaseSync,
  approvalId: string,
  nowIso: string,
  reason: string,
): number {
  const row = db
    .prepare('SELECT id, run_id, card_message_id, checkpoint_id FROM approvals WHERE id = ?')
    .get(approvalId) as
    | {
        id: string;
        run_id: string | null;
        card_message_id: string | null;
        checkpoint_id: string | null;
      }
    | undefined;
  if (!row) return 0;

  const clauses: string[] = ['ref_id = ?', 'dedupe_key = ?'];
  const params: string[] = [row.id, `heartbeat:approval:${row.id}`];

  if (row.card_message_id) {
    clauses.push('ref_id = ?');
    params.push(row.card_message_id);

    const cardMsg = db
      .prepare('SELECT content_json FROM messages WHERE id = ?')
      .get(row.card_message_id) as { content_json: string } | undefined;
    if (cardMsg?.content_json) {
      try {
        const parsed = JSON.parse(cardMsg.content_json) as Record<string, unknown>;
        if (typeof parsed['attention_id'] === 'string' && parsed['attention_id'].length > 0) {
          clauses.push('id = ?');
          params.push(parsed['attention_id']);
        }
      } catch {
        // Ignore malformed card JSON.
      }
    }
  }

  if (row.checkpoint_id) {
    const checkpointPending = db
      .prepare(`SELECT 1 AS hit FROM human_checkpoints WHERE id = ? AND status = 'pending' LIMIT 1`)
      .get(row.checkpoint_id) as { hit: number } | undefined;
    if (!checkpointPending) {
      clauses.push("(kind = 'approval' AND ref_id = ?)");
      params.push(row.checkpoint_id);
    }
  }

  if (row.run_id) {
    const otherPending = db
      .prepare(
        `SELECT 1 AS hit FROM approvals WHERE run_id = ? AND status = 'pending' AND id <> ?
         UNION ALL
         SELECT 1 AS hit FROM human_checkpoints WHERE run_id = ? AND status = 'pending'
         LIMIT 1`,
      )
      .get(row.run_id, row.id, row.run_id) as { hit: number } | undefined;
    if (!otherPending) {
      clauses.push("(kind = 'approval' AND ref_id = ?)");
      params.push(row.run_id);
    }
  }

  const res = db
    .prepare(
      `UPDATE attention_queue
       SET resolved_at = ?, suppressed_reason = COALESCE(suppressed_reason, ?)
       WHERE resolved_at IS NULL AND (${clauses.join(' OR ')})`,
    )
    .run(nowIso, reason, ...params);
  const changed = Number(res.changes);
  if (changed > 0) {
    appendEventLog(db, {
      eventType: 'capsule.updated',
      entityType: 'attention',
      entityId: row.id,
      payload: { resolved: changed, reason, approval_id: row.id },
      createdAt: nowIso,
    });
  }
  return changed;
}

export function readRequestsPayload(deps: InteractionRouteDeps) {
  const nowMs = Date.now();
  const approvalRows = deps.db
    .prepare(
      `SELECT a.*, m.thread_id
       FROM approvals a
       LEFT JOIN messages m ON m.id = a.card_message_id
       ORDER BY a.created_at DESC
       LIMIT 100`,
    )
    .all() as Array<{
    id: string;
    run_id: string;
    card_message_id: string;
    thread_id: string | null;
    connector: string;
    destination: string;
    use_case: string;
    impact_summary: string;
    risk_tier: 'low' | 'medium' | 'high';
    scope: 'once' | 'run' | 'always';
    status: 'pending' | 'approved' | 'denied' | 'expired';
    expires_at: string | null;
    created_at: string;
    dismissed_at?: string | null;
    checkpoint_id?: string | null;
    reissued_from_approval_id?: string | null;
    context_json?: string | null;
  }>;

  const structuredCards = deps.db
    .prepare(
      `SELECT c.*, t.id AS active_thread_id
       FROM interaction_cards c
       LEFT JOIN threads t ON t.id = c.thread_id
       ORDER BY c.created_at DESC
       LIMIT 100`,
    )
    .all() as Array<{
    id: string;
    thread_id: string;
    message_id: string;
    run_id: string | null;
    approval_id: string | null;
    card_kind: string;
    title: string | null;
    questions_json: string;
    status: 'pending' | 'answered' | 'dismissed' | 'expired';
    blocks_presence: number;
    expires_at: string | null;
    created_at: string;
    active_thread_id: string | null;
  }>;

  const cardRows = deps.db
    .prepare(
      `SELECT m.id, m.thread_id, m.content_json, m.created_at
       FROM messages m
       JOIN threads t ON t.id = m.thread_id
       WHERE m.role = 'card'
       ORDER BY m.created_at DESC
       LIMIT 100`,
    )
    .all() as Array<{
    id: string;
    thread_id: string;
    content_json: string;
    created_at: string;
  }>;

  const approvalMsgIds = new Set(approvalRows.map((a) => a.card_message_id));
  const structuredMsgIds = new Set(structuredCards.map((sc) => sc.message_id));
  const checkpointRows = deps.db
    .prepare('SELECT * FROM human_checkpoints ORDER BY created_at DESC, rowid DESC LIMIT 100')
    .all() as unknown as Array<import('../../approval/index.js').HumanCheckpointRow>;
  const checkpointMsgIds = new Set(checkpointRows.map((row) => row.card_message_id));

  const unified: Array<Record<string, unknown>> = approvalRows.map((a) => {
    const effectiveStatus =
      a.status === 'pending' && a.expires_at && Date.parse(a.expires_at) <= nowMs
        ? 'expired'
        : a.status;
    const actionDetail = approvalDetailFromContext(a.context_json ?? null);
    const projected = projectApprovalActionSummary({
      connector: a.connector,
      destination: formatApprovalDestinationLabel(a.use_case, a.destination, 'zh'),
      use_case: a.use_case,
      impact_summary: a.impact_summary,
      risk_tier: a.risk_tier,
      scope: a.scope,
      expires_at: a.expires_at,
      ...(actionDetail ? { detail: actionDetail } : {}),
    });
    const provenance = projectApprovalProvenance(actionDetail);
    const approvalOffers = parseApprovalOffers(a.context_json ?? null);
    return {
      id: a.id,
      source_kind: 'approval',
      title: a.impact_summary,
      subtitle: `${friendlyConnectorLabel(a.connector)} · ${formatApprovalDestinationLabel(a.use_case, a.destination, 'zh')}`,
      action_summary: projected.action_summary,
      risk_reason: projected.risk_reason,
      ...provenance,
      status: effectiveStatus,
      thread_id: a.thread_id ?? 'thread_main',
      message_id: a.card_message_id,
      approval_id: a.id,
      run_id: a.run_id,
      connector: a.connector,
      destination: formatApprovalDestinationLabel(a.use_case, a.destination, 'zh'),
      use_case: a.use_case,
      scope: a.scope,
      risk_tier: a.risk_tier,
      expires_at: a.expires_at,
      dismissed_at: a.dismissed_at ?? null,
      checkpoint_id: a.checkpoint_id ?? null,
      reissued_from_approval_id: a.reissued_from_approval_id ?? null,
      ...(approvalOffers ? { autonomy_offers: approvalOffers } : {}),
      is_jumpable: effectiveStatus === 'pending' && !a.dismissed_at && Boolean(a.thread_id),
      created_at: a.created_at,
    };
  });

  for (const row of checkpointRows) {
    const rec = rowToCheckpointRecord(row);
    unified.push({
      id: rec.id,
      source_kind: 'checkpoint',
      checkpoint_id: rec.id,
      checkpoint_kind: rec.kind,
      title: rec.title,
      subtitle: rec.prompt,
      status: rec.status,
      thread_id: rec.thread_id,
      message_id: row.card_message_id,
      run_id: rec.run_id,
      expires_at: null,
      decided_at: rec.decided_at ?? null,
      created_at: rec.created_at,
      evidence: rec.evidence,
      spend: rec.spend ?? null,
      merged_payment: Boolean(parsePaymentRequestJson(row.payment_request_json)),
      is_jumpable: rec.status === 'pending' && Boolean(rec.thread_id),
    });
  }

  for (const sc of structuredCards) {
    if (sc.approval_id && approvalRows.some((a) => a.id === sc.approval_id)) continue;
    // Personality proposal cards are represented by the richer proposal entry below.
    if (sc.card_kind === 'proposal') continue;
    const effectiveStatus =
      sc.status === 'pending' && sc.expires_at && Date.parse(sc.expires_at) <= nowMs
        ? 'expired'
        : sc.status;
    let subtitle = '';
    try {
      const qs = JSON.parse(sc.questions_json) as Array<{ prompt?: string }>;
      subtitle = qs[0]?.prompt ?? '';
    } catch {
      // ignore
    }
    unified.push({
      id: sc.message_id,
      card_id: sc.id,
      source_kind: 'card',
      card_kind: sc.card_kind,
      title:
        sc.title ||
        subtitle ||
        (sc.card_kind === 'email_setup' || sc.card_kind === 'external_agent_setup'
          ? ''
          : '轻声确认'),
      subtitle,
      status: effectiveStatus,
      thread_id: sc.thread_id,
      message_id: sc.message_id,
      expires_at: sc.expires_at,
      is_jumpable:
        effectiveStatus === 'pending' &&
        Boolean(sc.active_thread_id) &&
        (!sc.expires_at || Date.parse(sc.expires_at) > nowMs),
      created_at: sc.created_at,
    });
  }

  for (const msg of cardRows) {
    if (
      approvalMsgIds.has(msg.id) ||
      structuredMsgIds.has(msg.id) ||
      checkpointMsgIds.has(msg.id)
    ) {
      continue;
    }
    let parsed: Record<string, unknown> = {};
    try {
      parsed = JSON.parse(msg.content_json) as Record<string, unknown>;
    } catch {
      // Ignore unparseable card payload
    }
    if (parsed['kind'] === 'checkpoint') continue;
    const rawStatus = typeof parsed['status'] === 'string' ? parsed['status'] : 'pending';
    const expiresAt = typeof parsed['expires_at'] === 'string' ? parsed['expires_at'] : null;
    const effectiveStatus =
      rawStatus === 'pending' && expiresAt && Date.parse(expiresAt) <= nowMs
        ? 'expired'
        : rawStatus === 'resolved'
          ? 'answered'
          : rawStatus;

    unified.push({
      id: msg.id,
      source_kind: 'card',
      title:
        (typeof parsed['title'] === 'string' && parsed['title']) ||
        (typeof parsed['prompt'] === 'string' && parsed['prompt']) ||
        '轻声确认',
      subtitle: typeof parsed['prompt'] === 'string' ? parsed['prompt'] : '',
      status: effectiveStatus,
      thread_id: msg.thread_id,
      message_id: msg.id,
      expires_at: expiresAt,
      is_jumpable: effectiveStatus === 'pending',
      created_at: msg.created_at,
    });
  }

  const proposalRows = deps.db
    .prepare(
      `SELECT p.id, p.thread_id, p.run_id, p.doc_key, p.reason_md, p.status,
              p.decided_at, p.created_at, p.card_id, p.card_message_id, t.title AS thread_title
       FROM personality_proposals p
       LEFT JOIN threads t ON t.id = p.thread_id
       ORDER BY p.created_at DESC
       LIMIT 100`,
    )
    .all() as Array<{
    id: string;
    thread_id: string | null;
    run_id: string | null;
    doc_key: 'IDENTITY.md' | 'SOUL.md' | 'USER.md';
    reason_md: string;
    status: 'pending' | 'approved' | 'rejected' | 'stale';
    decided_at: string | null;
    created_at: string;
    card_id?: string | null | undefined;
    card_message_id?: string | null | undefined;
    thread_title: string | null;
  }>;

  for (const p of proposalRows) {
    const docLabel = p.doc_key === 'SOUL.md' ? '心性' : p.doc_key === 'USER.md' ? '关于你' : '自述';
    const reasonFirstLine = p.reason_md.trim().split(/\n/)[0]?.trim() ?? '';
    unified.push({
      id: p.id,
      source_kind: 'proposal',
      proposal_kind: 'personality',
      doc_key: p.doc_key,
      title: `关于「${docLabel}」的一处修改提议`,
      subtitle: reasonFirstLine || `提议修改 ${p.doc_key}`,
      status: p.status,
      thread_id: p.thread_id ?? 'thread_main',
      message_id: p.card_message_id ?? '',
      expires_at: null,
      decided_at: p.decided_at,
      is_jumpable: p.status === 'pending' && Boolean(p.thread_id),
      created_at: p.created_at,
    });
  }

  unified.sort((a, b) =>
    String(b['created_at'] ?? '').localeCompare(String(a['created_at'] ?? '')),
  );
  return { items: unified };
}

export function registerApprovalsRoutes(app: Hono<HonoEnv>, deps: InteractionRouteDeps): void {
  app.get('/api/approvals', (c) => {
    const rows = deps.db
      .prepare(
        `SELECT id, run_id, card_message_id, idempotency_key, connector, destination, use_case,
                impact_summary, script_preview, scope, risk_tier, status, expires_at, consumed_at,
                granted_by_device_id, decided_at, created_at, checkpoint_id, spend_fingerprint,
                dismissed_at, dismissed_by_device_id, reissued_from_approval_id, context_json
         FROM approvals ORDER BY created_at DESC LIMIT 100`,
      )
      .all() as Array<Record<string, unknown>>;
    const items = rows.map(({ context_json, ...row }) => {
      const offers = parseApprovalOffers(typeof context_json === 'string' ? context_json : null);
      return { ...row, ...(offers ? { autonomy_offers: offers } : {}) };
    });
    return c.json({ items });
  });

  app.get('/api/requests', (c) => {
    return c.json(readRequestsPayload(deps));
  });

  app.get('/api/requests/:id', (c) => {
    const id = c.req.param('id');
    const nowMs = Date.now();
    const loadRun = (runId: string | null | undefined) => {
      if (!runId) return null;
      const row = deps.db
        .prepare(
          `SELECT id, title, status, worker_label, worker_adapter, summary_md, thread_id
         FROM runs WHERE id = ? AND agent_role <> 'verifier'`,
        )
        .get(runId) as Record<string, unknown> | undefined;
      return row ?? null;
    };
    const loadThread = (threadId: string | null | undefined) => {
      if (!threadId) return null;
      const row = deps.db
        .prepare('SELECT id, title, kind FROM threads WHERE id = ?')
        .get(threadId) as Record<string, unknown> | undefined;
      return row ?? null;
    };
    const parseJsonObject = (raw: unknown): Record<string, unknown> => {
      if (typeof raw !== 'string' || !raw.trim()) return {};
      try {
        const parsed = JSON.parse(raw) as unknown;
        return parsed && typeof parsed === 'object' && !Array.isArray(parsed)
          ? (parsed as Record<string, unknown>)
          : {};
      } catch {
        return {};
      }
    };
    const parseJsonArray = (raw: unknown): unknown[] => {
      if (typeof raw !== 'string' || !raw.trim()) return [];
      try {
        const parsed = JSON.parse(raw) as unknown;
        return Array.isArray(parsed) ? parsed : [];
      } catch {
        return [];
      }
    };
    const questionPrompt = (q: unknown): string => {
      if (q && typeof q === 'object' && 'prompt' in q) {
        const prompt = (q as { prompt?: unknown }).prompt;
        if (typeof prompt === 'string') return prompt;
      }
      return '';
    };

    // 1. Approval request
    const approval = deps.db
      .prepare(
        `SELECT a.*, m.thread_id, m.content_json AS message_content_json
       FROM approvals a
       LEFT JOIN messages m ON m.id = a.card_message_id
       WHERE a.id = ?`,
      )
      .get(id) as Record<string, unknown> | undefined;
    if (approval) {
      const rawStatus = String(approval['status'] ?? 'pending');
      const expiresAt = (approval['expires_at'] as string | null) ?? null;
      const status =
        rawStatus === 'pending' && expiresAt && Date.parse(expiresAt) <= nowMs
          ? 'expired'
          : rawStatus;
      const approvalRun = loadRun((approval['run_id'] as string | null) ?? null);
      const threadId =
        (approval['thread_id'] as string | null) ??
        (approvalRun?.['thread_id'] as string | undefined) ??
        null;
      const detailContext = approvalDetailFromContext(
        typeof approval['context_json'] === 'string' ? (approval['context_json'] as string) : null,
      );
      const projected = projectApprovalActionSummary({
        connector: String(approval['connector'] ?? ''),
        destination: String(approval['destination'] ?? ''),
        use_case: String(approval['use_case'] ?? ''),
        impact_summary: String(approval['impact_summary'] ?? '需要确认'),
        script_preview: (approval['script_preview'] as string | null) ?? null,
        risk_tier:
          approval['risk_tier'] === 'high' || approval['risk_tier'] === 'medium'
            ? approval['risk_tier']
            : 'low',
        scope:
          approval['scope'] === 'run' || approval['scope'] === 'always'
            ? approval['scope']
            : 'once',
        expires_at: expiresAt,
        ...(detailContext ? { detail: detailContext } : {}),
      });
      const detailProvenance = projectApprovalProvenance(detailContext);
      const elicitationRow = deps.db
        .prepare('SELECT * FROM approval_elicitation_context WHERE approval_id = ?')
        .get(id) as
        | {
            approval_id: string;
            plugin_name: string;
            component_key: string;
            server_id: string;
            tool_name: string;
            mode: string | null;
            url: string | null;
            requested_schema_json: string;
            message: string;
            consumed_at: string | null;
          }
        | undefined;
      let elicitation: {
        readonly server_id: string;
        readonly plugin_name: string;
        readonly component_key: string;
        readonly tool_name: string;
        readonly mode: 'form' | 'url';
        readonly url: string | null;
        readonly message: string;
        readonly requested_schema: Record<string, unknown>;
        readonly approval_id: string;
        readonly expires_at: string | null;
        readonly consumed: boolean;
      } | null = null;
      if (elicitationRow) {
        let requestedSchema: Record<string, unknown> = {
          type: 'object',
          properties: {},
          required: [],
        };
        try {
          const parsed = JSON.parse(elicitationRow.requested_schema_json) as unknown;
          if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
            requestedSchema = parsed as Record<string, unknown>;
          }
        } catch {
          // keep empty projection
        }
        elicitation = {
          server_id: elicitationRow.server_id,
          plugin_name: elicitationRow.plugin_name,
          component_key: elicitationRow.component_key,
          tool_name: elicitationRow.tool_name,
          mode: elicitationRow.mode === 'url' ? 'url' : 'form',
          url: elicitationRow.url,
          message: elicitationRow.message,
          requested_schema: requestedSchema,
          approval_id: elicitationRow.approval_id,
          expires_at: expiresAt,
          consumed: elicitationRow.consumed_at !== null,
        };
      }
      return c.json({
        id,
        source_kind: 'approval',
        title: String(approval['impact_summary'] ?? '需要确认'),
        subtitle: `${friendlyConnectorLabel(String(approval['connector'] ?? ''))} · ${formatApprovalDestinationLabel(String(approval['use_case'] ?? ''), String(approval['destination'] ?? ''), 'zh')}`,
        action_summary: projected.action_summary,
        risk_reason: projected.risk_reason,
        ...detailProvenance,
        status,
        thread_id: threadId ?? 'thread_main',
        message_id: String(approval['card_message_id'] ?? ''),
        expires_at: expiresAt,
        created_at: String(approval['created_at'] ?? ''),
        decided_at: (approval['decided_at'] as string | null) ?? null,
        dismissed_at: (approval['dismissed_at'] as string | null) ?? null,
        questions: [],
        answers: null,
        approval: {
          id: String(approval['id']),
          connector: String(approval['connector'] ?? ''),
          destination: formatApprovalDestinationLabel(
            String(approval['use_case'] ?? ''),
            String(approval['destination'] ?? ''),
            'zh',
          ),
          destination_label_zh: formatApprovalDestinationLabel(
            String(approval['use_case'] ?? ''),
            String(approval['destination'] ?? ''),
            'zh',
          ),
          destination_label_en: formatApprovalDestinationLabel(
            String(approval['use_case'] ?? ''),
            String(approval['destination'] ?? ''),
            'en',
          ),
          use_case: String(approval['use_case'] ?? ''),
          impact_summary: String(approval['impact_summary'] ?? ''),
          action_summary: projected.action_summary,
          risk_reason: projected.risk_reason,
          ...detailProvenance,
          script_preview: (approval['script_preview'] as string | null) ?? null,
          scope: String(approval['scope'] ?? 'once'),
          risk_tier: String(approval['risk_tier'] ?? 'low'),
          status,
          expires_at: expiresAt,
          decided_at: (approval['decided_at'] as string | null) ?? null,
          consumed_at: (approval['consumed_at'] as string | null) ?? null,
          granted_by_device_id: (approval['granted_by_device_id'] as string | null) ?? null,
          dismissed_at: (approval['dismissed_at'] as string | null) ?? null,
          dismissed_by_device_id: (approval['dismissed_by_device_id'] as string | null) ?? null,
          checkpoint_id: (approval['checkpoint_id'] as string | null) ?? null,
          spend_fingerprint: (approval['spend_fingerprint'] as string | null) ?? null,
          reissued_from_approval_id:
            (approval['reissued_from_approval_id'] as string | null) ?? null,
          elicitation,
        },
        elicitation,
        proposal: null,
        run: approvalRun,
        thread: loadThread(threadId),
      });
    }

    // 1b. Human checkpoint request (by checkpoint id or card message id)
    const checkpointRow = deps.db
      .prepare('SELECT * FROM human_checkpoints WHERE id = ? OR card_message_id = ? LIMIT 1')
      .get(id, id) as import('../../approval/index.js').HumanCheckpointRow | undefined;
    if (checkpointRow) {
      const enriched = enrichCheckpointRecordForDisplay(deps.db, checkpointRow);
      return c.json({
        id: enriched.id,
        source_kind: 'checkpoint',
        checkpoint_kind: enriched.kind,
        title: enriched.title,
        subtitle: enriched.prompt,
        status: enriched.status,
        thread_id: enriched.thread_id,
        message_id: checkpointRow.card_message_id,
        expires_at: null,
        created_at: enriched.created_at,
        decided_at: enriched.decided_at ?? null,
        questions: [],
        answers: null,
        approval: null,
        proposal: null,
        checkpoint: enriched,
        evidence: enriched.evidence,
        run: loadRun(enriched.run_id),
        thread: loadThread(enriched.thread_id),
      });
    }

    // 2. Personality proposal (by proposal id, card id, or card message id)
    const proposal = deps.db
      .prepare(
        `SELECT * FROM personality_proposals
       WHERE id = ? OR card_id = ? OR card_message_id = ? LIMIT 1`,
      )
      .get(id, id, id) as Record<string, unknown> | undefined;
    if (proposal) {
      const docKey = String(proposal['doc_key'] ?? 'SOUL.md');
      const docLabel = docKey === 'SOUL.md' ? '心性' : docKey === 'USER.md' ? '关于你' : '自述';
      const reason = String(proposal['reason_md'] ?? '').trim();
      return c.json({
        id: String(proposal['id']),
        card_id: (proposal['card_id'] as string | null) ?? undefined,
        source_kind: 'proposal',
        proposal_kind: 'personality',
        doc_key: docKey,
        title: `关于「${docLabel}」的一处修改提议`,
        subtitle: reason.split(/\n/)[0]?.trim() || `提议修改 ${docKey}`,
        status: String(proposal['status'] ?? 'pending'),
        thread_id: (proposal['thread_id'] as string | null) ?? 'thread_main',
        message_id: (proposal['card_message_id'] as string | null) ?? '',
        expires_at: null,
        created_at: String(proposal['created_at'] ?? ''),
        decided_at: (proposal['decided_at'] as string | null) ?? null,
        questions: [],
        answers: null,
        approval: null,
        proposal: {
          id: String(proposal['id']),
          doc_key: docKey,
          base_sha256: String(proposal['base_sha256'] ?? ''),
          proposed_content_md: String(proposal['proposed_content_md'] ?? ''),
          diff_md: String(proposal['diff_md'] ?? ''),
          reason_md: reason,
          status: String(proposal['status'] ?? 'pending'),
          decided_at: (proposal['decided_at'] as string | null) ?? null,
        },
        run: loadRun((proposal['run_id'] as string | null) ?? null),
        thread: loadThread((proposal['thread_id'] as string | null) ?? null),
      });
    }

    // 3. Structured interaction card (by card id or message id)
    const card = deps.db
      .prepare(
        `SELECT c.*, m.content_json AS message_content_json, m.thread_id AS message_thread_id
       FROM interaction_cards c
       LEFT JOIN messages m ON m.id = c.message_id
       WHERE c.id = ? OR c.message_id = ?
       LIMIT 1`,
      )
      .get(id, id) as Record<string, unknown> | undefined;
    if (card) {
      const rawStatus = String(card['status'] ?? 'pending');
      const expiresAt = (card['expires_at'] as string | null) ?? null;
      const status =
        rawStatus === 'pending' && expiresAt && Date.parse(expiresAt) <= nowMs
          ? 'expired'
          : rawStatus;
      const questions = parseJsonArray(card['questions_json']);
      const msgContent = parseJsonObject(card['message_content_json']);
      const answersRaw = card['answers_json'] ?? msgContent['answers'];
      let answers: unknown = null;
      if (typeof answersRaw === 'string') {
        try {
          answers = JSON.parse(answersRaw) as unknown;
        } catch {
          answers = null;
        }
      } else if (answersRaw && typeof answersRaw === 'object') {
        answers = answersRaw;
      }
      const threadId = String(card['thread_id'] ?? card['message_thread_id'] ?? 'thread_main');
      const firstPrompt = questionPrompt(questions[0]);
      const cardKind = String(card['card_kind'] ?? 'question');
      let pluginCard: Record<string, unknown> | null = null;
      if (cardKind === 'plugin_setup' || cardKind === 'plugin_component_approval') {
        const params = parseJsonObject(card['questions_json']);
        const str = (value: unknown): string => (typeof value === 'string' ? value : '');
        const component =
          msgContent['component'] && typeof msgContent['component'] === 'object'
            ? (msgContent['component'] as Record<string, unknown>)
            : null;
        const scopes =
          msgContent['scopes'] && typeof msgContent['scopes'] === 'object'
            ? (msgContent['scopes'] as Record<string, unknown>)
            : null;
        const hookIsolationNotices = Array.isArray(msgContent['hook_isolation_notices'])
          ? (msgContent['hook_isolation_notices'] as unknown[])
              .map((item) => {
                const parsed = PluginHookIsolationNoticeSchema.safeParse(item);
                if (parsed.success) return parsed.data;
                if (!item || typeof item !== 'object' || Array.isArray(item)) return null;
                const obj = item as Record<string, unknown>;
                const hookKey = str(obj['hook_key']).trim();
                const notice = str(obj['isolation_notice']).trim();
                if (!hookKey || !notice) return null;
                const status =
                  obj['status'] === 'declarative_allowed' ||
                  obj['status'] === 'unsupported_disabled' ||
                  obj['status'] === 'host_command_disabled'
                    ? obj['status']
                    : 'host_command_disabled';
                return {
                  hook_key: hookKey,
                  ...(typeof obj['event'] === 'string' && obj['event'].trim()
                    ? { event: obj['event'].trim() }
                    : {}),
                  ...(typeof obj['display_name'] === 'string' && obj['display_name'].trim()
                    ? { display_name: obj['display_name'].trim() }
                    : {}),
                  status,
                  host_command_disabled: obj['host_command_disabled'] !== false,
                  isolation_notice: notice,
                };
              })
              .filter((v): v is NonNullable<typeof v> => v !== null)
          : [];
        const parsedSuggestedPermissions = PluginSuggestedPermissionsSchema.safeParse(
          msgContent['suggested_permissions'],
        );
        const suggestedPermissions = parsedSuggestedPermissions.success
          ? parsedSuggestedPermissions.data
          : null;
        pluginCard = {
          card_kind: cardKind,
          operation: str(params['operation']) || str(msgContent['operation']),
          approval_action: str(msgContent['approval_action']),
          plugin_name: str(msgContent['plugin_name']) || str(params['plugin_name']),
          display_name:
            str(msgContent['display_name']) ||
            str(msgContent['plugin_display_name']) ||
            str(msgContent['plugin_name']) ||
            str(params['plugin_name']),
          source_type: str(msgContent['source_type']),
          source_ref: str(msgContent['source_ref']),
          package_format: str(msgContent['package_format']),
          archive_sha256: str(msgContent['archive_sha256']),
          manifest_sha256: str(msgContent['manifest_sha256']),
          file_list: Array.isArray(msgContent['file_list'])
            ? msgContent['file_list'].filter((v): v is string => typeof v === 'string')
            : [],
          script_files: Array.isArray(msgContent['script_files'])
            ? msgContent['script_files'].filter((v): v is string => typeof v === 'string')
            : [],
          credential_handles: Array.isArray(msgContent['credential_handles'])
            ? msgContent['credential_handles'].filter((v): v is string => typeof v === 'string')
            : [],
          direct_mcp:
            msgContent['direct_mcp'] &&
            typeof msgContent['direct_mcp'] === 'object' &&
            !Array.isArray(msgContent['direct_mcp'])
              ? (msgContent['direct_mcp'] as Record<string, unknown>)
              : null,
          enabled: typeof msgContent['enabled'] === 'boolean' ? msgContent['enabled'] : null,
          component_type: str(msgContent['component_type']) || str(params['component_type']),
          component_key: str(msgContent['component_key']) || str(params['component_key']),
          component_display_name: str(msgContent['component_display_name']),
          digest: str(msgContent['digest']) || (component ? str(component['digest']) : ''),
          scopes: scopes
            ? {
                allowed_tools: Array.isArray(scopes['allowed_tools'])
                  ? scopes['allowed_tools'].filter((v): v is string => typeof v === 'string')
                  : [],
                egress_domains: Array.isArray(scopes['egress_domains'])
                  ? scopes['egress_domains'].filter((v): v is string => typeof v === 'string')
                  : [],
              }
            : null,
          component,
          components: Array.isArray(msgContent['components'])
            ? (msgContent['components'] as unknown[]).filter(
                (v): v is Record<string, unknown> =>
                  Boolean(v) && typeof v === 'object' && !Array.isArray(v),
              )
            : [],
          warnings: Array.isArray(msgContent['warnings'])
            ? msgContent['warnings'].filter((v): v is string => typeof v === 'string')
            : [],
          hook_isolation_notices: hookIsolationNotices,
          suggested_permissions: suggestedPermissions,
        };
      }
      const isSetupCard = cardKind === 'email_setup' || cardKind === 'external_agent_setup';
      const resolvedCardTitle =
        (typeof card['title'] === 'string' ? card['title'].trim() : '') ||
        (typeof msgContent['title'] === 'string' ? msgContent['title'].trim() : '') ||
        firstPrompt;
      return c.json({
        id: String(card['message_id'] ?? id),
        card_id: String(card['id']),
        source_kind: 'card',
        card_kind: cardKind,
        plugin_card: pluginCard,
        title: resolvedCardTitle || (isSetupCard ? '' : '轻声确认'),
        subtitle:
          typeof msgContent['prompt'] === 'string'
            ? msgContent['prompt']
            : questionPrompt(questions[0]),
        status,
        thread_id: threadId,
        message_id: String(card['message_id'] ?? id),
        expires_at: expiresAt,
        created_at: String(card['created_at'] ?? ''),
        decided_at: (card['resolved_at'] as string | null) ?? null,
        questions,
        answers,
        selected_value: msgContent['selected_value'] ?? null,
        selected_label: msgContent['selected_label'] ?? null,
        approval: null,
        proposal: null,
        run: loadRun((card['run_id'] as string | null) ?? null),
        thread: loadThread(threadId),
      });
    }

    // 4. Legacy card message
    const msg = deps.db
      .prepare(
        'SELECT id, thread_id, role, content_json, run_id, created_at FROM messages WHERE id = ?',
      )
      .get(id) as Record<string, unknown> | undefined;
    if (msg && typeof msg['content_json'] === 'string') {
      const parsed = parseJsonObject(msg['content_json']);
      if (msg['role'] === 'card' || parsed['card_id'] || parsed['questions'] || parsed['options']) {
        const rawStatus = String(parsed['status'] ?? 'pending');
        const expiresAt = typeof parsed['expires_at'] === 'string' ? parsed['expires_at'] : null;
        const status =
          rawStatus === 'pending' && expiresAt && Date.parse(expiresAt) <= nowMs
            ? 'expired'
            : rawStatus === 'resolved'
              ? 'answered'
              : rawStatus;
        const questions = Array.isArray(parsed['questions'])
          ? parsed['questions']
          : Array.isArray(parsed['options'])
            ? [
                {
                  id: 'q1',
                  prompt:
                    (typeof parsed['prompt'] === 'string' && parsed['prompt']) ||
                    (typeof parsed['title'] === 'string' && parsed['title']) ||
                    '请确认',
                  kind: parsed['kind'] === 'multi' ? 'multi_select' : 'single_select',
                  options: parsed['options'],
                },
              ]
            : [];
        const answers =
          parsed['answers'] ??
          (parsed['selected_value'] !== undefined
            ? { selected_value: parsed['selected_value'], selected_label: parsed['selected_label'] }
            : null);
        const threadId = String(msg['thread_id'] ?? 'thread_main');
        return c.json({
          id: String(msg['id']),
          source_kind: 'card',
          title:
            (typeof parsed['title'] === 'string' && parsed['title']) ||
            (typeof parsed['prompt'] === 'string' && parsed['prompt']) ||
            '轻声确认',
          subtitle: typeof parsed['prompt'] === 'string' ? parsed['prompt'] : '',
          status,
          thread_id: threadId,
          message_id: String(msg['id']),
          expires_at: expiresAt,
          created_at: String(msg['created_at'] ?? parsed['created_at'] ?? ''),
          decided_at: (typeof parsed['resolved_at'] === 'string' && parsed['resolved_at']) || null,
          questions,
          answers,
          selected_value: parsed['selected_value'] ?? null,
          selected_label: parsed['selected_label'] ?? null,
          approval: null,
          proposal: null,
          run: loadRun((msg['run_id'] as string | null) ?? null),
          thread: loadThread(threadId),
        });
      }
    }

    throw new AiloraError('ERR_NOT_FOUND', `Request "${id}" not found`);
  });

  app.post('/api/approvals/:id/decide', async (c) => {
    const body = await parseJsonRequest(c, ApprovalDecideRouteSchema);
    const approvalId = c.req.param('id');
    const session = c.get('session');
    const isChangesRequested = body.decision === 'changes_requested';
    const changeComment = body.comment?.trim() ?? '';
    if (body.comment !== undefined && !isChangesRequested) {
      throw new AiloraError(
        'ERR_VALIDATION',
        'comment is only valid when decision is changes_requested',
      );
    }
    const normalizedDecision =
      body.decision === 'approve' || body.decision === 'approved' ? 'approve' : 'deny';
    if (body.remember_offer_id && normalizedDecision !== 'approve') {
      throw new AiloraError('ERR_VALIDATION', 'A remember option requires an approval');
    }
    const actorDeviceId = session?.deviceId ?? body.decided_by_device_id ?? 'user';
    const before = deps.approvalGate.getById(approvalId);
    if (!before) {
      // ADR-0122: Allow deciding single-card `plugin_setup` / `plugin_component_approval`
      // proposals (e.g. `install_skill` and `register_mcp`) through `/api/approvals/:id/decide`
      // in addition to `/api/plugins/setup/:cardId/decide`, reusing the exact same atomic executor.
      const pluginCardRow = deps.db
        .prepare(
          `SELECT id FROM interaction_cards
           WHERE id = ? AND card_kind IN ('plugin_setup', 'plugin_component_approval')`,
        )
        .get(approvalId) as { id: string } | undefined;
      if (!pluginCardRow) {
        throw new AiloraError('ERR_NOT_FOUND', `Approval "${approvalId}" not found`);
      }
      if (isChangesRequested) {
        throw new AiloraError(
          'ERR_VALIDATION',
          'changes_requested is not supported for plugin/MCP setup confirmation cards',
        );
      }
      if (body.elicitation_content !== undefined) {
        throw new AiloraError(
          'ERR_VALIDATION',
          'elicitation_content is only valid for mcp_elicitation approvals',
        );
      }
      if (
        body.remember_offer_id ||
        body.remember_scope ||
        body.remember_for_routine ||
        body.remember_browser_session
      ) {
        throw new AiloraError(
          'ERR_VALIDATION',
          'Remember options are not supported for plugin/MCP setup confirmation cards',
        );
      }
      const decided = await decidePluginSetupCard(
        {
          db: deps.db,
          workspaceDataDir: deps.workspaceDataDir,
          deleteSecret: (handle) => deps.gateway.deleteEphemeralSecret(handle),
          mcpClose: deps.mcpClose,
          mcpTest: deps.mcpTest,
          flushEvents: () => deps.wsHub.flushPendingEvents(),
        },
        {
          cardId: pluginCardRow.id,
          decision: normalizedDecision === 'approve' ? 'confirm' : 'cancel',
          actor: actorDeviceId,
        },
      );
      return c.json({
        ...decided,
        id: pluginCardRow.id,
        status: decided.decision === 'confirm' ? 'approved' : 'denied',
      });
    }
    if (before.use_case === 'mcp_elicitation' && before.status !== 'pending') {
      // Never re-store or clean up one-time elicitation content after a decision exists.
      throw new AiloraError('ERR_CONFLICT', `Approval "${approvalId}" is already ${before.status}`);
    }

    const legacyModes: LegacyRememberMode[] = [];
    if (body.remember_scope) legacyModes.push('scope');
    if (body.remember_for_routine) legacyModes.push('routine');
    if (body.remember_browser_session) legacyModes.push('browser_session');
    if ((body.remember_offer_id ? 1 : 0) + legacyModes.length > 1) {
      throw new AiloraError(
        'ERR_VALIDATION',
        'Only one remember option may be combined in a single approval decision',
      );
    }
    let legacyGrant: ReturnType<typeof buildLegacyRememberGrant> | undefined;
    if (legacyModes.length === 1) {
      if (normalizedDecision !== 'approve') {
        throw new AiloraError('ERR_VALIDATION', 'A remember option requires an approval');
      }
      legacyGrant = buildLegacyRememberGrant(deps.db, before, legacyModes[0]!, Date.now());
    }

    if (body.elicitation_content !== undefined && normalizedDecision !== 'approve') {
      throw new AiloraError(
        'ERR_VALIDATION',
        'elicitation_content is only valid when approving an mcp_elicitation approval',
      );
    }

    if (isChangesRequested) {
      if (before.use_case === 'mcp_elicitation') {
        throw new AiloraError(
          'ERR_VALIDATION',
          'changes_requested is not supported for mcp_elicitation approvals',
        );
      }
      const rawContextRow = deps.db
        .prepare('SELECT context_json FROM approvals WHERE id = ?')
        .get(approvalId) as { context_json: string | null } | undefined;
      const actionContext = parseApprovalActionContext(rawContextRow?.context_json);
      if (
        actionContext &&
        typeof actionContext['runner_permission_request_id'] === 'string' &&
        actionContext['runner_permission_request_id'].trim().length > 0
      ) {
        throw new AiloraError(
          'ERR_VALIDATION',
          'changes_requested is not supported for external runner permission approvals',
        );
      }
      if (!before.run_id) {
        throw new AiloraError(
          'ERR_CONFLICT',
          'changes_requested requires an active waiting run linked to this approval',
        );
      }
    }

    let pendingElicitationHandle: string | null = null;
    let pendingElicitationContent: Record<string, unknown> | null = null;
    if (before.use_case === 'mcp_elicitation') {
      const contextRow = deps.db
        .prepare('SELECT * FROM approval_elicitation_context WHERE approval_id = ?')
        .get(approvalId) as
        | {
            mode: string | null;
            url: string | null;
            requested_schema_json: string;
            message: string;
          }
        | undefined;
      if (!contextRow) {
        throw new AiloraError(
          'ERR_VALIDATION',
          'MCP elicitation approval context is missing; cannot decide safely',
        );
      }
      if (normalizedDecision === 'approve') {
        const projection = projectionFromStoredContext(contextRow);
        pendingElicitationHandle = elicitationContentHandle(approvalId);
        pendingElicitationContent = validateElicitationContent(
          projection,
          body.elicitation_content ?? {},
        );
      }
    } else if (body.elicitation_content !== undefined) {
      throw new AiloraError(
        'ERR_VALIDATION',
        'elicitation_content is only valid for mcp_elicitation approvals',
      );
    }

    if (isChangesRequested) {
      const nowIso = new Date().toISOString();
      const nowMs = Date.parse(nowIso);
      if (
        before.status === 'pending' &&
        before.expires_at &&
        Number.isFinite(Date.parse(before.expires_at)) &&
        Date.parse(before.expires_at) <= nowMs
      ) {
        // Commit expiry outside the outer transaction so expired status persists consistently with approve/deny.
        try {
          deps.approvalGate.decideApproval(
            approvalId,
            { decision: 'deny', decided_by_device_id: actorDeviceId },
            { nowMs },
          );
        } catch (err) {
          if (err instanceof AiloraError && err.code === 'ERR_APPROVAL_EXPIRED') {
            withImmediateTx(deps.db, () => {
              resolveApprovalAttentionInTx(deps.db, approvalId, nowIso, 'expired');
            });
            deps.wsHub.flushPendingEvents();
          }
          throw err;
        }
      }
      const txResult = withImmediateTx(deps.db, () => {
        const linkedRun = before.run_id ? deps.runStore.getRunById(before.run_id) : null;
        if (
          !linkedRun ||
          (linkedRun.status !== 'awaiting_approval' && linkedRun.status !== 'interrupted')
        ) {
          throw new AiloraError(
            'ERR_CONFLICT',
            'changes_requested requires a linked run in awaiting_approval or interrupted state',
          );
        }
        const decided = deps.approvalGate.decideApproval(
          approvalId,
          {
            decision: 'deny',
            ...(body.scope ? { scope: body.scope } : {}),
            decided_by_device_id: actorDeviceId,
          },
          { nowMs: Date.parse(nowIso) },
        );
        resolveApprovalAttentionInTx(deps.db, decided.id, nowIso, 'changes_requested');
        appendAuditLog(deps.db, {
          actor: actorDeviceId,
          plane: 'approval',
          action: 'approval.changes_requested',
          targetRef: decided.id,
          metadata: {
            run_id: decided.run_id ?? null,
            checkpoint_id: decided.checkpoint_id ?? null,
            has_comment: Boolean(changeComment),
            device_id: actorDeviceId,
          },
          timestamp: nowIso,
        });
        const wasInterrupted = linkedRun.status === 'interrupted';
        const instruction = `用户对当前待确认操作提出了修改意见：${
          changeComment || '请根据上下文调整方案或金额后再重新发起确认'
        }`.slice(0, 2000);
        deps.runStore.transitionRun(linkedRun.id, 'running', {
          reason: 'approval_changes_requested',
          leaseOwner: 'resume_pending',
          leaseExpiresAt: new Date(Date.parse(nowIso) + 120_000).toISOString(),
          nextStep: 'resume_worker',
          checkpointState: {
            approval_decision: {
              approval_id: decided.id,
              decision: 'changes_requested',
              ...(decided.checkpoint_id ? { checkpoint_id: decided.checkpoint_id } : {}),
              has_comment: Boolean(changeComment),
            },
          },
          ...(wasInterrupted
            ? {
                recoveryState: {
                  ...parseRunRecoveryState(linkedRun.recovery_state_json),
                  resumed_at: nowIso,
                },
              }
            : {}),
          nowIso,
        });
        enqueueSteer(deps.db, {
          runId: linkedRun.id,
          threadId: linkedRun.thread_id,
          instruction,
          via: 'approval_changes_requested',
          ...(decided.checkpoint_id ? { checkpointId: decided.checkpoint_id } : {}),
          nowIso,
        });
        const agentMessageId = `amsg_${randomUUID()}`;
        try {
          deps.db
            .prepare(
              `INSERT INTO agent_messages (
                 id, thread_id, run_id, from_role, from_agent_id, to_role, to_agent_id,
                 kind, content, deliverables_json, metadata_json, created_at, delivered_at
               ) VALUES (?, ?, ?, 'main', 'main', 'subagent', ?, 'instruction', ?, '[]', ?, ?, NULL)`,
            )
            .run(
              agentMessageId,
              linkedRun.thread_id,
              linkedRun.id,
              linkedRun.id,
              instruction,
              JSON.stringify({
                via: 'approval_changes_requested',
                approval_id: decided.id,
                ...(decided.checkpoint_id ? { checkpoint_id: decided.checkpoint_id } : {}),
              }),
              nowIso,
            );
        } catch {
          // Legacy DB fixtures without migration 0010 still rely on enqueueSteer above.
        }
        return { updated: decided, linkedRun, agentMessageId };
      });
      const wakeupSubagent = (
        deps as {
          readonly onSubagentInstruction?:
            | ((info: {
                readonly threadId: string;
                readonly runId: string;
                readonly messageId: string;
              }) => void)
            | undefined;
        }
      ).onSubagentInstruction;
      wakeupSubagent?.({
        threadId: txResult.linkedRun.thread_id,
        runId: txResult.linkedRun.id,
        messageId: txResult.agentMessageId,
      });
      if (deps.onRunResumed) {
        deps.onRunResumed();
      } else {
        deps.onApprovalDecided?.(txResult.updated);
      }
      deps.progress?.note({
        threadId: txResult.linkedRun.thread_id,
        runId: txResult.linkedRun.id,
        state: 'working',
        reason: 'approval_changes_requested',
        isRoot: !txResult.linkedRun.parent_run_id,
      });
      deps.wsHub.flushPendingEvents();
      return c.json(txResult.updated);
    }

    let updated: ReturnType<typeof deps.approvalGate.decideApproval>;
    try {
      updated = deps.approvalGate.decideApproval(
        approvalId,
        {
          decision: normalizedDecision,
          ...(body.scope ? { scope: body.scope } : {}),
          ...(body.remember_offer_id ? { remember_offer_id: body.remember_offer_id } : {}),
          decided_by_device_id: actorDeviceId,
        },
        {
          ...(legacyGrant ? { legacyGrant } : {}),
          afterDecisionInTx: (record, meta) => {
            resolveApprovalAttentionInTx(deps.db, record.id, meta.nowIso, record.status);
            if (
              record.status === 'approved' &&
              pendingElicitationHandle &&
              pendingElicitationContent
            ) {
              const handle = pendingElicitationHandle;
              const decisionNowIso = meta.nowIso;
              onImmediateTxRollback(deps.db, () => {
                try {
                  deps.gateway.deleteEphemeralSecret(handle);
                } catch {
                  // best-effort rollback cleanup
                }
              });
              deps.gateway.storeEphemeralSecret(handle, JSON.stringify(pendingElicitationContent));
              deps.db
                .prepare(
                  'UPDATE approval_elicitation_context SET content_handle = ?, updated_at = ? WHERE approval_id = ?',
                )
                .run(handle, decisionNowIso, approvalId);
              appendAuditLog(deps.db, {
                actor: actorDeviceId,
                plane: 'approval',
                action: 'approval.elicitation_content_stored',
                targetRef: approvalId,
                metadata: {
                  contentType: 'mcp_elicitation',
                  value_logged: false,
                },
                timestamp: decisionNowIso,
              });
            }
            if (record.status === 'approved' && record.run_id && deps.inboxCoordinator) {
              const linkedRun = deps.runStore.getRunById(record.run_id);
              if (linkedRun?.worker_role === 'main_approval_anchor') {
                const safeApprovalId = record.id.replace(/[^a-zA-Z0-9_:-]/g, '');
                const isElicitation = record.use_case === 'mcp_elicitation';
                const untrustedContext = wrapUntrustedExternalContent(
                  `approval://${safeApprovalId}#context`,
                  `connector=${record.connector}; use_case=${record.use_case}; summary=${record.impact_summary}`,
                  { maxContentChars: 500 },
                );
                const directive = isElicitation
                  ? 'The user approved and submitted the requested MCP elicitation input. Retry the interrupted MCP tool call directly without passing this elicitation approval_id as the tool approval_id (the one-time elicitation response is matched automatically), and report the result directly to the user.'
                  : `The user approved your pending action (approval_id="${safeApprovalId}"). Resume immediately by executing the approved tool call with approval_id="${safeApprovalId}" and report the result directly to the user.`;
                deps.inboxCoordinator.enqueue({
                  threadId: linkedRun.thread_id,
                  kind: 'routine_event',
                  senderRole: 'system',
                  senderId: 'approval_gate',
                  sourceRunId: linkedRun.id,
                  dedupeKey: `approval_decided:${safeApprovalId}`,
                  priority: 50,
                  nowIso: meta.nowIso,
                  payload: {
                    routine_kind: 'approval_decision',
                    approval_id: safeApprovalId,
                    decision: record.status,
                    is_elicitation: isElicitation,
                    title: '用户已批准待确认操作',
                    detail: `${directive}\n${untrustedContext}`,
                  },
                });
              }
            }
          },
        },
      );
    } catch (err) {
      if (err instanceof AiloraError && err.code === 'ERR_APPROVAL_EXPIRED') {
        withImmediateTx(deps.db, () => {
          resolveApprovalAttentionInTx(deps.db, approvalId, new Date().toISOString(), 'expired');
        });
        deps.wsHub.flushPendingEvents();
      }
      throw err;
    }
    if (
      updated.status === 'approved' &&
      updated.checkpoint_id &&
      updated.reissued_from_approval_id
    ) {
      const nowIso = new Date().toISOString();
      withImmediateTx(deps.db, () => {
        appendAuditLog(deps.db, {
          actor: actorDeviceId,
          plane: 'approval',
          action: 'checkpoint.payment_reconfirmed',
          targetRef: updated.checkpoint_id,
          metadata: {
            run_id: updated.run_id ?? null,
            approval_id: updated.id,
            original_approval_id: updated.reissued_from_approval_id,
            spend_fingerprint: updated.spend_fingerprint ?? null,
            device_id: actorDeviceId,
          },
          timestamp: nowIso,
        });
      });
    }

    if (updated.run_id) {
      const linkedRun = deps.runStore.getRunById(updated.run_id);
      if (
        linkedRun &&
        (linkedRun.status === 'awaiting_approval' || linkedRun.status === 'interrupted')
      ) {
        if (updated.status === 'approved') {
          const wasInterrupted = linkedRun.status === 'interrupted';
          deps.runStore.transitionRun(linkedRun.id, 'running', {
            reason: wasInterrupted ? 'approval_approved_interrupted' : 'approval_approved',
            leaseOwner: 'resume_pending',
            leaseExpiresAt: new Date(Date.now() + 120_000).toISOString(),
            nextStep: 'resume_worker',
            ...(wasInterrupted
              ? {
                  recoveryState: {
                    ...parseRunRecoveryState(linkedRun.recovery_state_json),
                    resumed_at: new Date().toISOString(),
                  },
                }
              : {}),
          });
          deps.onApprovalDecided?.(updated);
          deps.progress?.note({
            threadId: linkedRun.thread_id,
            runId: linkedRun.id,
            state: 'working',
            reason: wasInterrupted ? 'approval_resumed_interrupted' : 'approval_approved',
            isRoot: !linkedRun.parent_run_id,
          });
        } else if (updated.status === 'denied') {
          deps.runStore.transitionRun(linkedRun.id, 'cancelled', {
            reason: 'approval_denied',
            acceptanceStatus: 'not_applicable',
          });
          deps.onRunCancelled?.(linkedRun.id, 'approval_denied');
          deps.progress?.note({
            threadId: linkedRun.thread_id,
            runId: linkedRun.id,
            state: 'idle',
            reason: 'approval_denied',
            terminal: true,
            isRoot: !linkedRun.parent_run_id,
          });
        }
      }
    }

    deps.wsHub.flushPendingEvents();
    return c.json(updated);
  });

  app.post('/api/approvals/:id/revoke', (c) => {
    const session = c.get('session');
    const nowMs = Date.now();
    const nowIso = new Date(nowMs).toISOString();
    const updated = withImmediateTx(deps.db, () => {
      const revoked = deps.approvalGate.revokeApproval(
        c.req.param('id'),
        session?.deviceId ?? 'user',
        nowMs,
      );
      resolveApprovalAttentionInTx(deps.db, revoked.id, nowIso, 'revoked');
      cleanupElicitationSecretForApproval(
        {
          db: deps.db,
          deleteSecret: (handle) => deps.gateway.deleteEphemeralSecret(handle),
        },
        revoked.id,
        nowIso,
      );
      return revoked;
    });
    deps.wsHub.flushPendingEvents();
    return c.json(updated);
  });

  app.post('/api/approvals/:id/dismiss', (c) => {
    const session = c.get('session');
    const approvalId = c.req.param('id');
    const existing = deps.approvalGate.getById(approvalId);
    const deleteSecret = (handle: string) => deps.gateway.deleteEphemeralSecret(handle);
    if (
      existing &&
      existing.use_case === 'mcp_elicitation' &&
      existing.status === 'pending' &&
      (!existing.expires_at || Date.parse(existing.expires_at) > Date.now())
    ) {
      const linkedRunBefore = existing.run_id ? deps.runStore.getRunById(existing.run_id) : null;
      const cancelled = cancelPendingElicitationApproval(
        { db: deps.db, runStore: deps.runStore, approvalGate: deps.approvalGate, deleteSecret },
        {
          approvalId,
          actorDeviceId: session?.deviceId ?? 'user',
        },
      );
      withImmediateTx(deps.db, () => {
        resolveApprovalAttentionInTx(deps.db, cancelled.id, new Date().toISOString(), 'denied');
      });
      const linkedRun = existing.run_id ? deps.runStore.getRunById(existing.run_id) : null;
      if (
        linkedRunBefore &&
        (linkedRunBefore.status === 'awaiting_approval' || linkedRunBefore.status === 'interrupted')
      ) {
        deps.onRunCancelled?.(linkedRunBefore.id, 'approval_cancelled');
      }
      deps.progress?.note({
        threadId: linkedRun?.thread_id ?? 'thread_main',
        runId: linkedRun?.id ?? existing.run_id ?? existing.id,
        state: 'idle',
        reason: 'approval_cancelled',
        terminal: true,
        isRoot: linkedRun ? !linkedRun.parent_run_id : true,
      });
      deps.wsHub.flushPendingEvents();
      return c.json(cancelled);
    }
    const updated = dismissExpiredApproval(
      { db: deps.db, runStore: deps.runStore, approvalGate: deps.approvalGate, deleteSecret },
      {
        approvalId,
        actorDeviceId: session?.deviceId ?? 'user',
      },
    );
    withImmediateTx(deps.db, () => {
      resolveApprovalAttentionInTx(deps.db, updated.id, new Date().toISOString(), 'dismissed');
    });
    deps.wsHub.flushPendingEvents();
    return c.json(updated);
  });

  app.post('/api/approvals/:id/reissue', (c) => {
    const session = c.get('session');
    const result = reissueExpiredApproval(
      {
        db: deps.db,
        runStore: deps.runStore,
        approvalGate: deps.approvalGate,
        deleteSecret: (handle) => deps.gateway.deleteEphemeralSecret(handle),
      },
      {
        approvalId: c.req.param('id'),
        actorDeviceId: session?.deviceId ?? 'user',
      },
    );
    withImmediateTx(deps.db, () => {
      resolveApprovalAttentionInTx(
        deps.db,
        result.original_approval_id,
        new Date().toISOString(),
        'reissued',
      );
    });
    deps.onRunResumed?.();
    deps.wsHub.flushPendingEvents();
    return c.json({ ok: true, ...result });
  });

  app.get('/api/approval-policy', (c) => c.json(loadApprovalPolicy(deps.db)));

  app.patch('/api/approval-policy', async (c) => {
    await parseJsonRequest(c, ApprovalPolicyPatchSchema);
    // ADR-0124 WS3: public read-only web_fetch is always auto-allowed; normalize legacy 'ask'
    // patches to 'auto' so PATCH/GET and runtime loadApprovalPolicy() stay 100% consistent.
    const next: ApprovalPolicyState = {
      web_fetch: 'auto',
      external_message: 'always_ask',
      payment_and_delete: 'always_once',
    };
    const nowIso = new Date().toISOString();
    withImmediateTx(deps.db, () => {
      deps.db
        .prepare(
          `INSERT INTO system_meta (key, value, updated_at) VALUES ('approval_policy_v1', ?, ?)
         ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at`,
        )
        .run(JSON.stringify(next), nowIso);
      appendAuditLog(deps.db, {
        actor: c.get('session')?.deviceId ?? 'user',
        plane: 'approval',
        action: 'approval.policy.updated',
        targetRef: 'approval_policy_v1',
        metadata: { ...next },
        timestamp: nowIso,
      });
    });
    return c.json(next);
  });

  app.post('/api/cards/:id/interact', (c) => {
    const id = c.req.param('id');
    const approval = deps.approvalGate.getById(id);
    if (!approval) {
      throw new AiloraError('ERR_NOT_FOUND', `Card or approval "${id}" not found`);
    }
    return c.json({
      approval,
      reissue_required: approval.status === 'expired',
    });
  });

  app.post('/api/cards/:id/resolve', async (c) => {
    const id = c.req.param('id');
    const cardRow = deps.db
      .prepare(
        'SELECT id, message_id, thread_id, run_id, card_kind, title, questions_json, status, expires_at FROM interaction_cards WHERE id = ? OR message_id = ?',
      )
      .get(id, id) as
      | {
          id: string;
          message_id: string;
          thread_id: string;
          run_id: string | null;
          card_kind: string;
          title: string;
          questions_json: string;
          status: string;
          expires_at: string | null;
        }
      | undefined;

    const targetMessageId = cardRow?.message_id ?? id;
    const row = deps.db
      .prepare('SELECT id, thread_id, role, content_json FROM messages WHERE id = ?')
      .get(targetMessageId) as
      | {
          id: string;
          thread_id: string;
          role: string;
          content_json: string;
        }
      | undefined;
    if (!row || row.role !== 'card') {
      throw new AiloraError('ERR_NOT_FOUND', `Card "${id}" not found`);
    }

    let current: Record<string, unknown> = {};
    try {
      current = safeJsonParse(row.content_json, z.record(z.unknown()));
    } catch {
      current = {};
    }
    const contentKind =
      typeof current['card_kind'] === 'string'
        ? current['card_kind']
        : typeof current['kind'] === 'string'
          ? current['kind']
          : null;
    const isSetupCard =
      cardRow?.card_kind === 'email_setup' ||
      cardRow?.card_kind === 'external_agent_setup' ||
      contentKind === 'email_setup' ||
      contentKind === 'external_agent_setup';
    if (isSetupCard) {
      c.header('cache-control', 'no-store');
    }

    const body = await parseJsonRequest(c, CardResolveSchema);
    const linkedApproval = deps.db
      .prepare('SELECT id FROM approvals WHERE card_message_id = ?')
      .get(targetMessageId) as { id: string } | undefined;
    if (linkedApproval) {
      throw new AiloraError(
        'ERR_VALIDATION',
        'Approval requests must be resolved through /api/approvals/:id/decide',
      );
    }
    if (cardRow?.card_kind === 'proposal') {
      const linkedProposal = deps.db
        .prepare('SELECT id FROM personality_proposals WHERE card_id = ? OR card_message_id = ?')
        .get(cardRow.id, targetMessageId) as { id: string } | undefined;
      if (linkedProposal) {
        throw new AiloraError(
          'ERR_VALIDATION',
          `Proposal cards must be decided through /api/identity/proposals/${linkedProposal.id}/decide`,
        );
      }
    }
    if (
      cardRow?.card_kind === 'plugin_setup' ||
      cardRow?.card_kind === 'plugin_component_approval'
    ) {
      throw new AiloraError(
        'ERR_VALIDATION',
        `Plugin cards must be decided through /api/plugins/setup/${cardRow.id}/decide`,
      );
    }

    const cardTableStatus = body.status === 'denied' ? 'dismissed' : 'answered';
    let effectiveSelectedValue = body.selected_value;
    if (isSetupCard) {
      if (body.answers !== undefined) {
        throw new AiloraError(
          'ERR_VALIDATION',
          'Setup card resolution does not accept answers payloads',
        );
      }
      const expectedValue = cardTableStatus === 'dismissed' ? 'dismissed' : 'configured';
      if (effectiveSelectedValue !== undefined && effectiveSelectedValue !== expectedValue) {
        throw new AiloraError(
          'ERR_VALIDATION',
          `Setup card resolution selected_value must be "${expectedValue}" for status "${body.status}"`,
        );
      }
      effectiveSelectedValue = expectedValue;
    }

    const nowIso = new Date().toISOString();
    const nowMs = Date.parse(nowIso);

    let reminderAction = '';
    if (typeof effectiveSelectedValue === 'string') reminderAction = effectiveSelectedValue;
    if (!reminderAction && body.answers) {
      const answersObj = body.answers as Record<string, unknown>;
      const raw = answersObj['trash_action'] ?? Object.values(answersObj)[0];
      if (typeof raw === 'string') reminderAction = raw;
      else if (Array.isArray(raw) && typeof raw[0] === 'string') reminderAction = raw[0];
    }
    let reminderResult: { restored: boolean; muted: boolean } | null = null;
    const reminderMeta = current['reminder'] as
      { target_kind?: string; target_id?: string } | undefined;
    if (
      cardRow?.card_kind === 'reminder' &&
      reminderMeta &&
      (reminderMeta.target_kind === 'item' || reminderMeta.target_kind === 'board') &&
      typeof reminderMeta.target_id === 'string'
    ) {
      const decision = applyTrashReminderDecision({
        db: deps.db,
        targetKind: reminderMeta.target_kind,
        targetId: reminderMeta.target_id,
        action: reminderAction || 'let_expire',
        ...(typeof current['attention_id'] === 'string'
          ? { attentionId: current['attention_id'] }
          : {}),
        nowIso,
      });
      reminderResult = { restored: decision.restored, muted: decision.muted };
    }

    withImmediateTx(deps.db, () => {
      const liveMsgRow = deps.db
        .prepare('SELECT content_json FROM messages WHERE id = ?')
        .get(row.id) as { content_json: string } | undefined;
      let liveCurrent: Record<string, unknown> = current;
      if (liveMsgRow) {
        try {
          liveCurrent = safeJsonParse(liveMsgRow.content_json, z.record(z.unknown()));
        } catch {
          liveCurrent = current;
        }
      }

      if (isSetupCard) {
        if (cardRow) {
          const liveCard = deps.db
            .prepare('SELECT status, expires_at FROM interaction_cards WHERE id = ?')
            .get(cardRow.id) as { status: string; expires_at: string | null } | undefined;
          if (!liveCard) {
            throw new AiloraError('ERR_NOT_FOUND', `Card "${id}" not found`);
          }
          if (liveCard.status !== 'pending') {
            throw new AiloraError('ERR_CONFLICT', 'This setup card was already resolved');
          }
          if (liveCard.expires_at && Date.parse(liveCard.expires_at) <= nowMs) {
            throw new AiloraError('ERR_CONFLICT', 'This setup card has expired');
          }
          const cardUpdate = deps.db
            .prepare(
              `UPDATE interaction_cards
               SET status = ?, resolved_at = ?, updated_at = ?
               WHERE id = ? AND status = 'pending'`,
            )
            .run(cardTableStatus, nowIso, nowIso, cardRow.id);
          if (cardUpdate.changes !== 1) {
            throw new AiloraError('ERR_CONFLICT', 'This setup card was already resolved');
          }
        } else {
          const liveStatus =
            typeof liveCurrent['status'] === 'string' ? liveCurrent['status'] : 'pending';
          if (liveStatus !== 'pending') {
            throw new AiloraError('ERR_CONFLICT', 'This setup card was already resolved');
          }
          const liveExpires =
            typeof liveCurrent['expires_at'] === 'string' ? liveCurrent['expires_at'] : null;
          if (liveExpires && Date.parse(liveExpires) <= nowMs) {
            throw new AiloraError('ERR_CONFLICT', 'This setup card has expired');
          }
        }
      }

      const updatedContent: Record<string, unknown> = {
        ...liveCurrent,
        status: body.status,
        ...(effectiveSelectedValue !== undefined ? { selected_value: effectiveSelectedValue } : {}),
        ...(body.selected_label !== undefined ? { selected_label: body.selected_label } : {}),
        ...(!isSetupCard && body.answers !== undefined ? { answers: body.answers } : {}),
        resolved_at: nowIso,
      };
      if (isSetupCard) {
        delete updatedContent['answers'];
      }

      deps.db
        .prepare('UPDATE messages SET content_json = ? WHERE id = ?')
        .run(JSON.stringify(updatedContent), row.id);
      if (cardRow) {
        if (!isSetupCard) {
          deps.db
            .prepare(
              `UPDATE interaction_cards
             SET status = ?, answers_json = COALESCE(?, answers_json), resolved_at = ?, updated_at = ?
             WHERE id = ?`,
            )
            .run(
              cardTableStatus,
              body.answers ? JSON.stringify(body.answers) : null,
              nowIso,
              nowIso,
              cardRow.id,
            );
        }
        // Resolve the attention row tied to this card so the capsule/digest never keeps
        // showing a request the user has already answered or dismissed.
        const markAttention = (whereSql: string, ...params: string[]) =>
          deps.db
            .prepare(
              `UPDATE attention_queue
             SET resolved_at = ?, suppressed_reason = COALESCE(suppressed_reason, ?)
             WHERE resolved_at IS NULL AND ${whereSql}`,
            )
            .run(nowIso, cardTableStatus, ...params);
        const linkedAttentionId =
          typeof current['attention_id'] === 'string' ? current['attention_id'] : null;
        if (linkedAttentionId) {
          markAttention('id = ?', linkedAttentionId);
        }
        if (cardRow.card_kind === 'reminder') {
          if (reminderMeta?.target_kind && typeof reminderMeta.target_id === 'string') {
            markAttention(
              "kind = 'digest' AND ref_id = ?",
              `${reminderMeta.target_kind}:${reminderMeta.target_id}`,
            );
          }
        } else if (!linkedAttentionId) {
          markAttention(
            "kind IN ('run_alert', 'digest') AND ref_id = ? AND title = ?",
            cardRow.run_id ?? cardRow.thread_id,
            cardRow.title,
          );
          if (cardRow.run_id) {
            markAttention(
              'dedupe_key = ?',
              `worker_card:${cardRow.run_id}:${cardRow.title.slice(0, 80)}`,
            );
          }
        }
      }
      appendEventLog(deps.db, {
        eventType: 'card.updated',
        entityType: 'card',
        entityId: cardRow?.id ?? row.id,
        payload: {
          card_id: cardRow?.id ?? row.id,
          message_id: row.id,
          thread_id: row.thread_id,
          status: cardTableStatus,
        },
        createdAt: nowIso,
      });
    });
    deps.wsHub.flushPendingEvents();
    return c.json({
      ok: true,
      id: row.id,
      thread_id: row.thread_id,
      status: cardTableStatus,
      ...(reminderResult ? { reminder: reminderResult } : {}),
    });
  });

  // ---------------------------------------------------------------------------
  // Wave 5 — Browser matrix, connector policies, pre-approvals, capabilities & receipts
  // ---------------------------------------------------------------------------
}

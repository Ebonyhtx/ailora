import { Hono } from 'hono';
import { z } from 'zod';
import { AiloraError, formatApprovalDestinationLabel, safeJsonParse } from '@ailora/protocol';
import {
  BrowserSessionGrantStore,
  PreapprovalStore,
  enrichCheckpointRecordForDisplay,
  loadApprovalPolicy,
  parsePaymentRequestJson,
  projectApprovalActionSummary,
  rowToCheckpointRecord,
  type ApprovalPolicyState,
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
import { parseRunRecoveryState } from '../../orchestrator/index.js';
import { applyTrashReminderDecision } from '../../steward/index.js';
import {
  cancelPendingElicitationApproval,
  cleanupElicitationSecretForApproval,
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
    decision: z.enum(['approve', 'deny', 'approved', 'denied']),
    scope: z.enum(['once', 'run', 'always']).optional(),
    decided_by_device_id: z.string().min(1).max(128).optional(),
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

export function registerApprovalsRoutes(app: Hono<HonoEnv>, deps: InteractionRouteDeps): void {
  const preapprovalStore = deps.preapprovalStore;
  app.get('/api/approvals', (c) => {
    const rows = deps.db
      .prepare(
        `SELECT id, run_id, card_message_id, idempotency_key, connector, destination, use_case,
                impact_summary, script_preview, scope, risk_tier, status, expires_at, consumed_at,
                granted_by_device_id, decided_at, created_at, checkpoint_id, spend_fingerprint,
                dismissed_at, dismissed_by_device_id, reissued_from_approval_id
         FROM approvals ORDER BY created_at DESC LIMIT 100`,
      )
      .all();
    return c.json({ items: rows });
  });

  app.get('/api/requests', (c) => {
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
      const projected = projectApprovalActionSummary({
        connector: a.connector,
        destination: formatApprovalDestinationLabel(a.use_case, a.destination, 'zh'),
        use_case: a.use_case,
        impact_summary: a.impact_summary,
        risk_tier: a.risk_tier,
        scope: a.scope,
        expires_at: a.expires_at,
      });
      return {
        id: a.id,
        source_kind: 'approval',
        title: a.impact_summary,
        subtitle: `${friendlyConnectorLabel(a.connector)} · ${formatApprovalDestinationLabel(a.use_case, a.destination, 'zh')}`,
        action_summary: projected.action_summary,
        risk_reason: projected.risk_reason,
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
        title: sc.title || subtitle || '轻声确认',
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
      const docLabel =
        p.doc_key === 'SOUL.md' ? '心性' : p.doc_key === 'USER.md' ? '关于你' : '自述';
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
    return c.json({ items: unified });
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
      });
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
          archive_sha256: str(msgContent['archive_sha256']),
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
        };
      }
      return c.json({
        id: String(card['message_id'] ?? id),
        card_id: String(card['id']),
        source_kind: 'card',
        card_kind: cardKind,
        plugin_card: pluginCard,
        title: String(card['title'] ?? msgContent['title'] ?? (firstPrompt || '轻声确认')),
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
    const normalizedDecision =
      body.decision === 'approve' || body.decision === 'approved' ? 'approve' : 'deny';
    const actorDeviceId = session?.deviceId ?? body.decided_by_device_id ?? 'user';
    const before = deps.approvalGate.getById(approvalId);
    if (!before) throw new AiloraError('ERR_NOT_FOUND', `Approval "${approvalId}" not found`);
    if (before.use_case === 'mcp_elicitation' && before.status !== 'pending') {
      // Never re-store or clean up one-time elicitation content after a decision exists.
      throw new AiloraError('ERR_CONFLICT', `Approval "${approvalId}" is already ${before.status}`);
    }

    if (
      [body.remember_scope, body.remember_for_routine, body.remember_browser_session].filter(
        Boolean,
      ).length > 1
    ) {
      throw new AiloraError(
        'ERR_VALIDATION',
        'Only one remember option may be combined in a single approval decision',
      );
    }

    if (body.remember_scope) {
      if (normalizedDecision !== 'approve') {
        throw new AiloraError('ERR_VALIDATION', 'remember_scope requires an approval');
      }
      if (before.risk_tier === 'high') {
        throw new AiloraError(
          'ERR_APPROVAL_HIGH_RISK_SCOPE',
          'High-risk actions always require a fresh once confirmation',
        );
      }
      const capabilityGrantRequest = {
        connector: before.connector,
        destination: before.destination,
        use_case: before.use_case,
      };
      if (!preapprovalStore.isGrantableCapabilityAction(capabilityGrantRequest)) {
        throw new AiloraError(
          'ERR_APPROVAL_HIGH_RISK_SCOPE',
          'Payments, permanent deletes, and external sends cannot be remembered as a long-lived grant',
        );
      }
      PreapprovalStore.validateCapabilityGrantTarget(capabilityGrantRequest, {
        reversibleWriteTargets: preapprovalStore.reversibleWriteTargets,
      });
    }

    if (body.remember_browser_session) {
      if (normalizedDecision !== 'approve') {
        throw new AiloraError('ERR_VALIDATION', 'remember_browser_session requires an approval');
      }
      if (before.risk_tier === 'high') {
        throw new AiloraError(
          'ERR_APPROVAL_HIGH_RISK_SCOPE',
          'High-risk browser actions always require a fresh once confirmation',
        );
      }
      const metaRowForSession = before.run_id
        ? (deps.db
            .prepare("SELECT value_json FROM run_context WHERE run_id = ? AND key = 'task_meta'")
            .get(before.run_id) as { value_json: string } | undefined)
        : undefined;
      let routineBoundForSession = false;
      if (metaRowForSession) {
        try {
          const meta = JSON.parse(metaRowForSession.value_json) as { routine_id?: unknown };
          routineBoundForSession = typeof meta.routine_id === 'string' && Boolean(meta.routine_id);
        } catch {
          routineBoundForSession = false;
        }
      }
      if (
        before.connector.trim().toLowerCase() !== 'browser' ||
        !PreapprovalStore.isBrowserSessionGrantableUseCase(before.use_case) ||
        !before.run_id ||
        before.run_id === 'browser' ||
        routineBoundForSession
      ) {
        throw new AiloraError(
          'ERR_VALIDATION',
          'remember_browser_session requires a benign browser click/type approval in a task run',
        );
      }
    }

    let routineIdForRemember: string | undefined;
    if (body.remember_for_routine) {
      if (normalizedDecision !== 'approve') {
        throw new AiloraError('ERR_VALIDATION', 'remember_for_routine requires an approval');
      }
      if (before.risk_tier === 'high') {
        throw new AiloraError(
          'ERR_APPROVAL_HIGH_RISK_SCOPE',
          'High-risk actions always require a fresh once confirmation',
        );
      }
      if (PreapprovalStore.isNonDelegableUseCase(before.use_case)) {
        throw new AiloraError(
          'ERR_VALIDATION',
          'Payments, deletes, and external sends cannot be granted to an unattended routine',
        );
      }
      if (!before.run_id) {
        throw new AiloraError(
          'ERR_VALIDATION',
          'remember_for_routine requires a scheduled routine run',
        );
      }
      const approvedRunId = before.run_id;
      const metaRow = deps.db
        .prepare("SELECT value_json FROM run_context WHERE run_id = ? AND key = 'task_meta'")
        .get(approvedRunId) as { value_json: string } | undefined;
      let routineId: string | undefined;
      if (metaRow) {
        try {
          const meta = JSON.parse(metaRow.value_json) as { routine_id?: unknown };
          if (typeof meta.routine_id === 'string' && meta.routine_id) routineId = meta.routine_id;
        } catch {
          routineId = undefined;
        }
      }
      if (!routineId) {
        throw new AiloraError(
          'ERR_VALIDATION',
          'remember_for_routine requires a scheduled routine run',
        );
      }
      routineIdForRemember = routineId;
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

    const updated = deps.approvalGate.decideApproval(
      approvalId,
      {
        decision: normalizedDecision,
        ...(body.scope ? { scope: body.scope } : {}),
        decided_by_device_id: actorDeviceId,
      },
      {
        afterDecisionInTx: (record) => {
          if (
            record.status !== 'approved' ||
            !pendingElicitationHandle ||
            !pendingElicitationContent
          ) {
            return;
          }
          const handle = pendingElicitationHandle;
          const decisionNowIso = new Date().toISOString();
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
        },
      },
    );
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

    if (body.remember_scope && updated.status === 'approved') {
      // Dedupe/merge by capability tuple inside PreapprovalStore. Never store safety red lines.
      preapprovalStore.createCapabilityGrant({
        connector: updated.connector,
        destination: updated.destination,
        use_case: updated.use_case,
        source_approval_id: updated.id,
        actorDeviceId,
      });
    }

    if (body.remember_browser_session && updated.status === 'approved' && updated.run_id) {
      new BrowserSessionGrantStore(deps.db).create({
        runId: updated.run_id,
        site: updated.destination,
        useCase: updated.use_case,
        sourceApprovalId: updated.id,
        actorDeviceId,
      });
    }

    if (routineIdForRemember && updated.status === 'approved') {
      const activeExisting = preapprovalStore
        .list(false)
        .some(
          (item) =>
            item.routine_id === routineIdForRemember &&
            item.connector === updated.connector &&
            item.destination === updated.destination &&
            item.use_case === updated.use_case &&
            Date.parse(item.expires_at) > Date.now(),
        );
      if (!activeExisting) {
        preapprovalStore.create(
          {
            connector: updated.connector,
            destination: updated.destination,
            use_case: updated.use_case,
            currency: 'USD',
            constraints: { source_approval_id: updated.id },
            expires_at: new Date(Date.now() + 30 * 24 * 60 * 60 * 1000).toISOString(),
            routine_id: routineIdForRemember,
            max_actions: 200,
          },
          actorDeviceId,
        );
      }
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
    const updated = deps.approvalGate.revokeApproval(
      c.req.param('id'),
      session?.deviceId ?? 'user',
    );
    cleanupElicitationSecretForApproval(
      {
        db: deps.db,
        deleteSecret: (handle) => deps.gateway.deleteEphemeralSecret(handle),
      },
      updated.id,
    );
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
      const cancelled = cancelPendingElicitationApproval(
        { db: deps.db, runStore: deps.runStore, approvalGate: deps.approvalGate, deleteSecret },
        {
          approvalId,
          actorDeviceId: session?.deviceId ?? 'user',
        },
      );
      const linkedRun = existing.run_id ? deps.runStore.getRunById(existing.run_id) : null;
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
    deps.onRunResumed?.();
    deps.wsHub.flushPendingEvents();
    return c.json({ ok: true, ...result });
  });

  app.get('/api/approval-policy', (c) => c.json(loadApprovalPolicy(deps.db)));

  app.patch('/api/approval-policy', async (c) => {
    const body = await parseJsonRequest(c, ApprovalPolicyPatchSchema);
    const cur = loadApprovalPolicy(deps.db);
    const next: ApprovalPolicyState = {
      web_fetch: body.web_fetch ?? cur.web_fetch,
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
    const body = await parseJsonRequest(c, CardResolveSchema);
    const cardRow = deps.db
      .prepare(
        'SELECT id, message_id, thread_id, run_id, card_kind, title, questions_json FROM interaction_cards WHERE id = ? OR message_id = ?',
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

    const nowIso = new Date().toISOString();
    let current: Record<string, unknown> = {};
    try {
      const parsed = safeJsonParse(row.content_json, z.record(z.unknown()));
      current = parsed;
    } catch {
      current = {};
    }
    const cardTableStatus = body.status === 'denied' ? 'dismissed' : 'answered';
    const updatedContent = {
      ...current,
      status: body.status,
      ...(body.selected_value !== undefined ? { selected_value: body.selected_value } : {}),
      ...(body.selected_label !== undefined ? { selected_label: body.selected_label } : {}),
      ...(body.answers !== undefined ? { answers: body.answers } : {}),
      resolved_at: nowIso,
    };

    let reminderAction = '';
    if (typeof body.selected_value === 'string') reminderAction = body.selected_value;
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
      deps.db
        .prepare('UPDATE messages SET content_json = ? WHERE id = ?')
        .run(JSON.stringify(updatedContent), row.id);
      if (cardRow) {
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

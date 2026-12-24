import { randomUUID } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import {
  formatApprovalDestinationLabel,
  type ApprovalActionDetail,
  type ApprovalScope,
  type AutonomyOffer,
  type CheckpointSpend,
  type RiskTier,
} from '@ailora/protocol';
import { appendEventLog, withImmediateTxIfNeeded } from '../db/index.js';

export interface ApprovalActionSummaryInput {
  readonly connector: string;
  readonly destination: string;
  readonly use_case: string;
  readonly impact_summary: string;
  readonly script_preview?: string | null | undefined;
  readonly risk_tier: RiskTier;
  readonly scope: ApprovalScope;
  readonly expires_at?: string | null | undefined;
  readonly detail?: ApprovalActionDetail | undefined;
}

/**
 * Locale-neutral provenance projection. The web client renders localized copy from these
 * structured fields instead of displaying pre-baked Chinese prose in an English UI.
 */
export function projectApprovalProvenance(detail?: ApprovalActionDetail | null | undefined): {
  readonly body_source?: string | undefined;
  readonly tainted?: boolean | undefined;
} {
  if (!detail) return {};
  return {
    ...(detail.body_source ? { body_source: detail.body_source } : {}),
    ...((detail.external_recipients?.length ?? 0) > 0 ? { tainted: true } : {}),
  };
}

/**
 * Server-side structured approval summary (ADR-0050 / E2-2). The card never guesses what an
 * approval is about from natural language; it renders this projection from structured fields.
 */
export function projectApprovalActionSummary(input: ApprovalActionSummaryInput): {
  readonly action_summary: string;
  readonly risk_reason: string;
} {
  const connector = input.connector.trim().toLowerCase();
  const useCase = input.use_case.trim().toLowerCase();
  const label = formatApprovalDestinationLabel(input.use_case, input.destination, 'zh');
  if (connector === 'email' || useCase === 'email_send' || useCase === 'send_email') {
    const summary = input.impact_summary.trim() || `想发一封邮件给 ${label}`;
    return {
      action_summary: summary,
      risk_reason: '邮件发出后无法撤回，需要你确认。',
    };
  }
  const commandHint = input.script_preview?.trim()
    ? input.script_preview.trim().split(/\r?\n/)[0]!.slice(0, 160)
    : '';
  if (connector === 'browser') {
    if (useCase === 'browser_purchase') {
      return {
        action_summary: `向 ${label} 支付款项（仅本次）`,
        risk_reason: '支付会实际扣款，每次都需要你单独确认，不能长期授权。',
      };
    }
    if (useCase === 'browser_send') {
      return {
        action_summary: `在 ${label} 发送或发布内容`,
        risk_reason: '对外发送后可能无法撤回，需要你本次确认。',
      };
    }
    if (useCase === 'browser_delete') {
      return {
        action_summary: `在 ${label} 删除内容`,
        risk_reason: '删除后可能无法恢复，需要你本次确认。',
      };
    }
    if (useCase === 'browser_fill_credential') {
      const summary = input.impact_summary.trim();
      return {
        action_summary: summary || `在 ${label} 填充已保存的个人凭据`,
        risk_reason:
          '凭据只会填入当前完全同源的页面；每次都需要你确认，卡片与记录不会显示密钥内容。',
      };
    }
    const effects = input.detail?.effects ?? [];
    if (
      useCase === 'browser_navigate' ||
      useCase === 'browser_snapshot' ||
      useCase === 'browser_scroll' ||
      useCase === 'browser_screenshot' ||
      (effects.length > 0 && effects.every((effect) => effect === 'read_only'))
    ) {
      return {
        action_summary: `查看 ${label} 的页面`,
        risk_reason: '只读取页面内容，不会提交或修改页面状态。',
      };
    }
    if (useCase === 'browser_action_unknown' || effects.includes('unknown')) {
      return {
        action_summary: `在 ${label} 操作网页（效果未知，需要你确认）`,
        risk_reason: '无法确认这个操作是否只读，可能需要提交内容或改变页面状态。',
      };
    }
    return {
      action_summary: `在 ${label} 操作网页（${useCase === 'browser_type' ? '输入内容' : '点击元素'}）`,
      risk_reason: '网页上的操作可能会提交表单、上传或下载内容，需要你本次确认。',
    };
  }
  if (
    useCase === 'runner_file_read' ||
    useCase === 'runner_file_write' ||
    useCase === 'runner_command'
  ) {
    const summary = input.impact_summary.trim() || `项目工作区：${label}`;
    return {
      action_summary: summary,
      risk_reason:
        '外部代理会在这台设备的这个项目工作区里操作；可以只批准本次，或交给它长期自己处理。',
    };
  }
  if (useCase === 'worker_package_install') {
    return {
      action_summary: `安装项目依赖：${label}`,
      risk_reason: '安装依赖会下载并执行外部包，需要你确认依赖集合。',
    };
  }
  if (
    useCase === 'worker_shell_exec' ||
    useCase === 'worker_shell_job' ||
    useCase === 'worker_test_run' ||
    useCase === 'worker_build_run' ||
    useCase === 'worker_acceptance_check'
  ) {
    return {
      action_summary: commandHint ? `在隔离沙箱中运行：${commandHint}` : `在隔离沙箱中运行任务命令`,
      risk_reason: '命令会在隔离的工作区沙箱内执行。',
    };
  }
  if (useCase === 'github_write' || connector === 'github') {
    return {
      action_summary: `更新 GitHub 仓库 ${label}`,
      risk_reason: '会修改远程仓库内容，需要你本次确认。',
    };
  }
  if (connector === 'http' || connector === 'search') {
    return {
      action_summary: `访问外部服务 ${label}`,
      risk_reason: '会向外部服务发起网络请求并读取返回内容。',
    };
  }
  if (connector === 'mcp' || connector.startsWith('mcp:')) {
    return {
      action_summary: `调用外部工具：${label}`,
      risk_reason: '外部工具可能执行你未预期的操作，返回内容按不可信数据处理。',
    };
  }
  if (connector === 'sandbox') {
    return {
      action_summary: commandHint
        ? `在隔离沙箱中执行：${commandHint}`
        : `在隔离沙箱中执行操作（${label}）`,
      risk_reason: '操作将在隔离的工作区沙箱内执行。',
    };
  }
  return {
    action_summary: input.impact_summary,
    risk_reason:
      input.risk_tier === 'high'
        ? '这是高风险操作，需要你在场逐次确认。'
        : input.risk_tier === 'medium'
          ? '这个操作会影响外部状态或项目环境。'
          : '按当前授权范围执行。',
  };
}

export interface ApprovalCardInput {
  readonly threadId: string;
  readonly runId: string;
  readonly cardMessageId: string;
  readonly approvalId: string;
  readonly title: string;
  readonly prompt: string;
  readonly connector: string;
  readonly destination: string;
  readonly riskTier: RiskTier;
  readonly scope?: ApprovalScope | undefined;
  readonly expiresAt: string | null;
  readonly routineId?: string | undefined;
  readonly autonomyOffers?: readonly AutonomyOffer[] | undefined;
  readonly useCase?: string | undefined;
  readonly scriptPreview?: string | null | undefined;
  readonly actionSummary?: string | undefined;
  readonly riskReason?: string | undefined;
  readonly detail?: ApprovalActionDetail | undefined;
  readonly checkpointId?: string | null | undefined;
  readonly spendFingerprint?: string | null | undefined;
  readonly paymentReconfirm?: boolean | undefined;
  readonly previousApprovalId?: string | null | undefined;
  readonly spend?: CheckpointSpend | undefined;
  readonly elicitation?: Record<string, unknown> | undefined;
}

export type BuiltApprovalCardPayload = Record<string, unknown> & {
  readonly id: string;
  readonly card_id: string;
  readonly kind: 'approval';
  readonly card_kind: 'approval';
  readonly approval_id: string;
  readonly title: string;
  readonly prompt: string;
  readonly action_summary: string;
  readonly risk_reason: string;
  readonly connector: string;
  readonly destination: string;
  readonly risk_tier: RiskTier;
  readonly status: 'pending';
  readonly expires_at: string | null;
};

export function buildApprovalCardPayload(
  input: ApprovalCardInput & { readonly cardId: string },
): BuiltApprovalCardPayload {
  const useCase = input.useCase ?? '';
  const projected =
    input.actionSummary && input.riskReason
      ? { action_summary: input.actionSummary, risk_reason: input.riskReason }
      : projectApprovalActionSummary({
          connector: input.connector,
          destination: input.destination,
          use_case: useCase,
          impact_summary: input.title,
          script_preview: input.scriptPreview ?? null,
          risk_tier: input.riskTier,
          scope: input.scope ?? 'once',
          expires_at: input.expiresAt,
          ...(input.detail ? { detail: input.detail } : {}),
        });
  const payload: Record<string, unknown> = {
    id: input.cardMessageId,
    card_id: input.cardId,
    kind: 'approval',
    card_kind: 'approval',
    approval_id: input.approvalId,
    title: input.title,
    prompt: input.prompt,
    action_summary: projected.action_summary,
    risk_reason: projected.risk_reason,
    connector: input.connector,
    destination: input.destination,
    risk_tier: input.riskTier,
    status: 'pending',
    expires_at: input.expiresAt,
  };
  if (useCase) payload['use_case'] = useCase;
  if (input.routineId) payload['routine_id'] = input.routineId;
  const provenance = projectApprovalProvenance(input.detail);
  if (provenance.body_source) payload['body_source'] = provenance.body_source;
  if (provenance.tainted) payload['tainted'] = true;
  if (input.autonomyOffers && input.autonomyOffers.length > 0) {
    payload['autonomy_offers'] = input.autonomyOffers;
  }
  if (input.scriptPreview) payload['script_preview'] = input.scriptPreview;
  if (input.checkpointId) {
    payload['checkpoint_id'] = input.checkpointId;
    payload['checkpoint_kind'] = 'spend';
    payload['merged_payment'] = true;
  }
  if (input.spendFingerprint) payload['spend_fingerprint'] = input.spendFingerprint;
  if (input.spend) payload['spend'] = input.spend;
  if (input.paymentReconfirm) {
    payload['payment_reconfirm'] = true;
    payload['previous_approval_id'] = input.previousApprovalId ?? null;
  }
  if (input.elicitation) {
    payload['card_kind'] = 'approval';
    payload['kind'] = 'approval';
    payload['elicitation'] = input.elicitation;
  }
  return payload as BuiltApprovalCardPayload;
}

/**
 * Writes the approval row's `interaction_cards` row, `messages` card and event log records
 * inside one transaction (composes with an enclosing transaction when one is active).
 */
export function writeApprovalCardInTx(
  db: DatabaseSync,
  input: ApprovalCardInput,
): {
  readonly cardId: string;
  readonly payload: BuiltApprovalCardPayload;
} {
  const nowIso = new Date().toISOString();
  const cardId = `crd_${randomUUID().slice(0, 12)}`;
  const payload = buildApprovalCardPayload({ ...input, cardId });
  withImmediateTxIfNeeded(db, () => {
    db.prepare(
      `INSERT INTO interaction_cards (
         id, thread_id, message_id, run_id, approval_id, card_kind, title,
         questions_json, status, blocks_presence, expires_at, created_at, updated_at
       ) VALUES (?, ?, ?, ?, ?, 'approval', ?, '[]', 'pending', 0, ?, ?, ?)`,
    ).run(
      cardId,
      input.threadId,
      input.cardMessageId,
      input.runId,
      input.approvalId,
      input.title,
      input.expiresAt,
      nowIso,
      nowIso,
    );
    db.prepare(
      `INSERT INTO messages (
         id, thread_id, role, content_json, client_mutation_id, run_id, unread, created_at
       ) VALUES (?, ?, 'card', ?, NULL, ?, 1, ?)`,
    ).run(input.cardMessageId, input.threadId, JSON.stringify(payload), input.runId, nowIso);
    appendEventLog(db, {
      eventType: 'card.updated',
      entityType: 'card',
      entityId: cardId,
      payload: {
        card_id: cardId,
        message_id: input.cardMessageId,
        thread_id: input.threadId,
        approval_id: input.approvalId,
        ...(input.checkpointId ? { checkpoint_id: input.checkpointId } : {}),
      },
      createdAt: nowIso,
    });
    appendEventLog(db, {
      eventType: 'message.created',
      entityType: 'message',
      entityId: input.cardMessageId,
      payload: {
        message_id: input.cardMessageId,
        thread_id: input.threadId,
        role: 'card',
        content: payload,
      },
      createdAt: nowIso,
    });
  });
  return { cardId, payload };
}

/**
 * Updates the approval card message payload after a decision/expiry/dismiss/reissue and emits a
 * `card.updated` event. Leaves checkpoint-kind messages untouched (checkpoint records own them).
 */
export function updateApprovalCardMessageInTx(
  db: DatabaseSync,
  cardMessageId: string,
  patch: Record<string, unknown>,
  nowIso: string,
): void {
  const row = db
    .prepare("SELECT content_json, thread_id FROM messages WHERE id = ? AND role = 'card'")
    .get(cardMessageId) as { content_json: string; thread_id: string } | undefined;
  if (!row) return;
  try {
    const parsed = JSON.parse(row.content_json) as unknown;
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return;
    const obj = parsed as Record<string, unknown>;
    if (obj['kind'] !== 'approval') return;
    const next = { ...obj, ...patch };
    withImmediateTxIfNeeded(db, () => {
      db.prepare('UPDATE messages SET content_json = ? WHERE id = ?').run(
        JSON.stringify(next),
        cardMessageId,
      );
      appendEventLog(db, {
        eventType: 'card.updated',
        entityType: 'message',
        entityId: cardMessageId,
        payload: {
          message_id: cardMessageId,
          thread_id: row.thread_id,
          kind: 'approval',
          ...(obj['approval_id'] ? { approval_id: obj['approval_id'] } : {}),
          ...patch,
        },
        createdAt: nowIso,
      });
    });
  } catch {
    // Malformed legacy card payloads remain untouched.
  }
}

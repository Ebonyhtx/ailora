import {
  WarningCircle as AlertCircle,
  Check,
  CaretDown as ChevronDown,
  CaretRight as ChevronRight,
  Clock,
  GitDiff as FileDiff,
  CircleNotch as Loader2,
  ShieldWarning as ShieldAlert,
  X,
} from '@phosphor-icons/react';
import { useState } from 'react';
import type { InteractionQuestion } from '@ailora/protocol';
import type { CopyBundle } from '../lib/i18n.js';
import { useAiloraDialog } from './ui/useAiloraDialog.js';
import type { LocaleCode, RequestDetailPayload, RequestEntry } from '../lib/types.js';
import { SoftScrollArea } from './SoftScroll.js';
import { CheckpointDetailSection, type CheckpointDecision } from './CheckpointCard.js';
import { formatLongPendingHint } from '../lib/request-queue.js';
import {
  ElicitationFields,
  cleanElicitationValues,
  initialElicitationValues,
  validateElicitationValues,
  type ElicitationValues,
} from './ElicitationFields.js';

export interface RequestDetailDialogProps {
  readonly open: boolean;
  readonly detail: RequestDetailPayload | null;
  readonly loading: boolean;
  readonly locale: LocaleCode;
  readonly timezone: string;
  readonly copy: CopyBundle;
  readonly onClose: () => void;
  readonly onJumpToThread?: ((threadId: string, messageId: string) => void) | undefined;
  readonly onOpenRun?: ((runId: string) => void) | undefined;
  readonly onDecideProposal?:
    ((proposalId: string, decision: 'approve' | 'reject') => Promise<void>) | undefined;
  readonly onDecideCheckpoint?:
    | ((checkpointId: string, decision: CheckpointDecision, comment?: string) => Promise<void>)
    | undefined;
  readonly onReissueApproval?: ((approvalId: string) => Promise<void>) | undefined;
  readonly onDismissApproval?: ((approvalId: string) => Promise<void>) | undefined;
  readonly onDecideApproval?:
    | ((
        approvalId: string,
        decision: 'approved' | 'denied',
        options?: {
          readonly elicitationContent?: Readonly<Record<string, unknown>> | undefined;
        },
      ) => Promise<void>)
    | undefined;
  readonly onDecidePluginCard?:
    | ((messageId: string, cardId: string, decision: 'confirm' | 'cancel') => Promise<void>)
    | undefined;
  readonly onOpenAttachment?: ((libraryItemId: string) => void) | undefined;
  readonly nowMs?: number | undefined;
}

const ANSWER_KEY_LABELS: Record<string, string> = {
  new_name: '名字',
  name: '名字',
  nickname: '称呼',
  topic: '主题',
  genre: '类型',
  purpose: '用途',
  length: '篇幅',
  theme: '笺色',
  title: '题目',
  prompt: '想说的话',
  decision: '选择',
  scope: '范围',
};

/** Internal decision enum values are always shown as the same human phrases used on slips. */
const ANSWER_VALUE_LABELS: Record<string, string> = {
  ask_first: '只创建，每次先问我',
  allow_auto: '允许并创建',
  cancel: '取消',
  approve: '同意',
  reject: '不同意',
  allow: '允许',
  deny: '婉拒',
  once: '仅这一次',
  run: '仅这件事',
  always: '长期允许',
  auto: '每次自动办理',
};

const ANSWER_VALUE_LABELS_EN: Record<string, string> = {
  ask_first: 'Create, ask me first',
  allow_auto: 'Allow and create',
  cancel: 'Cancel',
  approve: 'Approve',
  reject: 'Decline',
  allow: 'Allow',
  deny: 'Decline',
  once: 'This once',
  run: 'This task',
  always: 'Always allow',
  auto: 'Auto-run each time',
};

function scalarText(raw: unknown, isEn = false): string | null {
  if (typeof raw === 'string') {
    const trimmed = raw.trim();
    if (!trimmed) return null;
    const labels = isEn ? ANSWER_VALUE_LABELS_EN : ANSWER_VALUE_LABELS;
    const decisionLabel = labels[trimmed] ?? ANSWER_VALUE_LABELS[trimmed];
    return decisionLabel ?? trimmed;
  }
  if (typeof raw === 'number') return String(raw);
  if (typeof raw === 'boolean') return isEn ? (raw ? 'Yes' : 'No') : raw ? '是' : '否';
  return null;
}

function rawScalarText(raw: unknown): string | null {
  if (typeof raw === 'string') return raw.trim() ? raw.trim() : null;
  if (typeof raw === 'number') return String(raw);
  if (typeof raw === 'boolean') return raw ? '是' : '否';
  return null;
}

function collectAnswerValues(raw: unknown, isEn = false): string[] {
  const scalar = scalarText(raw, isEn);
  if (scalar !== null) return [scalar];
  if (Array.isArray(raw)) return raw.flatMap((item) => collectAnswerValues(item, isEn));
  if (raw && typeof raw === 'object') {
    const obj = raw as Record<string, unknown>;
    for (const key of [
      'selected_label',
      'label',
      'selected_value',
      'value',
      'answer',
      'answers',
      'selected',
      'id',
    ]) {
      const val = obj[key];
      if (val === undefined || val === null || val === '') continue;
      const found = collectAnswerValues(val, isEn);
      if (found.length > 0) return found;
    }
    return Object.values(obj).flatMap((item) => collectAnswerValues(item, isEn));
  }
  return [];
}

function collectRawAnswerValues(raw: unknown): string[] {
  const scalar = rawScalarText(raw);
  if (scalar !== null) return [scalar];
  if (Array.isArray(raw)) return raw.flatMap(collectRawAnswerValues);
  if (raw && typeof raw === 'object') {
    const obj = raw as Record<string, unknown>;
    for (const key of [
      'selected_label',
      'label',
      'selected_value',
      'value',
      'answer',
      'answers',
      'selected',
      'id',
    ]) {
      const val = obj[key];
      if (val === undefined || val === null || val === '') continue;
      const found = collectRawAnswerValues(val);
      if (found.length > 0) return found;
    }
    return Object.values(obj).flatMap(collectRawAnswerValues);
  }
  return [];
}

function rawAnswerForQuestion(
  answers: unknown,
  questionId: string,
  singleQuestion: boolean,
): unknown {
  if (!answers || typeof answers !== 'object' || Array.isArray(answers)) return answers;
  const map = answers as Record<string, unknown>;
  if (map[questionId] !== undefined) return map[questionId];
  const nested = map['answers'];
  if (nested && typeof nested === 'object' && !Array.isArray(nested)) {
    const nestedMap = nested as Record<string, unknown>;
    if (nestedMap[questionId] !== undefined) return nestedMap[questionId];
  }
  if (singleQuestion) {
    const keys = Object.keys(map).filter(
      (k) => k !== 'selected_value' && k !== 'selected_label' && k !== 'answers',
    );
    if (keys.length === 1) return map[keys[0]!];
  }
  return undefined;
}

function humanizeAnswers(
  answers: unknown,
  selectedLabel?: unknown,
  selectedValue?: unknown,
  isEn = false,
): string[] {
  const topLabel = scalarText(selectedLabel, isEn);
  if (topLabel) return [topLabel];
  if (!answers) {
    const topValue = scalarText(selectedValue, isEn);
    if (topValue) return [topValue];
  }
  if (!answers || typeof answers !== 'object' || Array.isArray(answers)) {
    return collectAnswerValues(answers, isEn);
  }
  const obj = answers as Record<string, unknown>;
  const objLabel = scalarText(obj['selected_label'], isEn);
  if (objLabel) return [objLabel];
  const objValue = scalarText(obj['selected_value'], isEn);
  if (objValue) return [objValue];
  const entries = Object.entries(obj).filter(
    ([, value]) => value !== null && value !== undefined && value !== '',
  );
  if (entries.length === 0) return [];
  if (entries.length === 1) {
    const [key, value] = entries[0]!;
    const text = collectAnswerValues(value, isEn).join(isEn ? ', ' : '、');
    if (!text) return [];
    const label = ANSWER_KEY_LABELS[key];
    if (label) return [isEn ? `${key.replace(/_/g, ' ')}: ${text}` : `${label}：${text}`];
    return [text];
  }
  return entries
    .map(([key, value]) => {
      const text = collectAnswerValues(value, isEn).join(isEn ? ', ' : '、');
      if (!text) return '';
      const label = isEn
        ? key.replace(/_/g, ' ')
        : (ANSWER_KEY_LABELS[key] ?? key.replace(/_/g, ' '));
      return isEn ? `${label}: ${text}` : `${label}：${text}`;
    })
    .filter((line) => line.length > 0);
}

function resolveQuestionAnswer(
  q: InteractionQuestion,
  answers: unknown,
  singleQuestion: boolean,
  selectedLabel?: unknown,
  selectedValue?: unknown,
  isEn = false,
): { readonly values: string[]; readonly display: string[]; readonly raw: unknown } {
  const raw = rawAnswerForQuestion(answers, q.id, singleQuestion);
  const values = collectRawAnswerValues(raw);
  if (values.length === 0 && singleQuestion && typeof selectedValue === 'string') {
    const rawSelected = selectedValue.trim();
    if (rawSelected) values.push(rawSelected);
  }
  const optionLabel = new Map((q.options ?? []).map((opt) => [opt.id, opt.label] as const));
  const display = values.map((value) => scalarText(optionLabel.get(value) ?? value, isEn) ?? value);
  if (display.length === 0) {
    const label = scalarText(selectedLabel, isEn);
    if (label) display.push(label);
  }
  return { values, display, raw };
}

function formatMoment(
  iso: string | null | undefined,
  locale: LocaleCode,
  timezone: string,
): string {
  if (!iso) return '';
  try {
    const date = new Date(iso);
    const sameYear = date.getFullYear() === new Date().getFullYear();
    return new Intl.DateTimeFormat(locale === 'en-US' ? 'en-US' : 'zh-CN', {
      ...(sameYear ? {} : { year: 'numeric' }),
      month: 'short',
      day: 'numeric',
      hour: '2-digit',
      minute: '2-digit',
      hour12: false,
      timeZone: timezone || undefined,
    }).format(date);
  } catch {
    return iso;
  }
}

function connectorLabel(connector: string, isEn: boolean): string {
  const key = connector.trim().toLowerCase();
  const zh: Record<string, string> = {
    http: '网页',
    email: '邮件',
    browser: '浏览器',
    fs: '本地文件',
    file: '本地文件',
    sandbox: '命令',
    search: '搜索',
    github: 'GitHub',
    mcp: '外部工具',
  };
  const en: Record<string, string> = {
    http: 'web',
    email: 'email',
    browser: 'browser',
    fs: 'local files',
    file: 'local files',
    sandbox: 'command',
    search: 'search',
    github: 'GitHub',
    mcp: 'external tool',
  };
  if (key.startsWith('mcp:')) return isEn ? 'external tool' : '外部工具';
  return (isEn ? en[key] : zh[key]) ?? (isEn ? 'a tool' : '一个工具');
}

function destinationLabel(
  destination: string,
  connector: string,
  useCase: string,
  isEn: boolean,
  labelZh?: string,
  labelEn?: string,
): string {
  const value = destination.trim();
  if (!value) return '';
  if (useCase === 'worker_package_install') {
    return (isEn ? labelEn : labelZh) ?? value;
  }
  if (connector.trim().toLowerCase() === 'sandbox' || /^tasks\/[A-Za-z0-9_-]+/i.test(value)) {
    return isEn ? 'its own workspace' : '这次任务的工作区';
  }
  if (value.startsWith('cred://')) return isEn ? 'a stored credential' : '已存凭据';
  return value;
}

function diffLines(
  diff: string,
): Array<{ readonly kind: 'add' | 'del' | 'meta' | 'ctx'; readonly text: string }> {
  return diff
    .split(/\r?\n/)
    .filter((line) => line.length > 0)
    .map((line) => {
      if (line.startsWith('+++') || line.startsWith('---') || line.startsWith('@@')) {
        return { kind: 'meta' as const, text: line };
      }
      if (line.startsWith('+')) return { kind: 'add' as const, text: line.slice(1) };
      if (line.startsWith('-')) return { kind: 'del' as const, text: line.slice(1) };
      return { kind: 'ctx' as const, text: line };
    });
}

export function RequestDetailDialog({
  open,
  detail,
  loading,
  locale,
  timezone,
  copy,
  onClose,
  onJumpToThread,
  onOpenRun,
  onDecideProposal,
  onDecideCheckpoint,
  onReissueApproval,
  onDismissApproval,
  onDecideApproval,
  onDecidePluginCard,
  onOpenAttachment,
  nowMs,
}: RequestDetailDialogProps) {
  const {
    ref,
    onCancel: onDialogCancel,
    onClickBackdrop,
    dialogProps,
  } = useAiloraDialog(open, onClose);
  const isEn = locale === 'en-US';
  const [actionBusy, setActionBusy] = useState(false);
  const [actionError, setActionError] = useState<string | null>(null);
  const [elicitationDrafts, setElicitationDrafts] = useState<Record<string, ElicitationValues>>({});
  const effectiveNowMs = nowMs ?? Date.now();
  const runCheckpointDecision = async (
    checkpointId: string,
    decision: CheckpointDecision,
    comment?: string,
  ) => {
    if (!onDecideCheckpoint || actionBusy) return;
    setActionBusy(true);
    setActionError(null);
    try {
      await onDecideCheckpoint(checkpointId, decision, comment);
    } catch (err) {
      setActionError(
        err instanceof Error && err.message ? err.message : '操作没有完成，请稍后再试。',
      );
    } finally {
      setActionBusy(false);
    }
  };
  const runApprovalLifecycle = async (action: (() => Promise<void>) | undefined) => {
    if (!action || actionBusy) return;
    setActionBusy(true);
    setActionError(null);
    try {
      await action();
    } catch (err) {
      setActionError(
        err instanceof Error && err.message ? err.message : '操作没有完成，请稍后再试。',
      );
    } finally {
      setActionBusy(false);
    }
  };

  const statusLabel = (status: RequestEntry['status']): string => {
    const map = copy.requestStatus as Record<string, string>;
    return map[status] ?? status;
  };

  const statusTone = (status: RequestEntry['status']) => {
    if (status === 'approved' || status === 'answered') {
      return { bg: 'rgba(61, 116, 87, 0.14)', fg: 'var(--ailora-accent-sage)' };
    }
    if (status === 'denied' || status === 'rejected' || status === 'stale') {
      return { bg: 'rgba(179, 69, 59, 0.14)', fg: 'var(--ailora-accent-danger)' };
    }
    if (status === 'pending') {
      return { bg: 'rgba(176, 116, 40, 0.15)', fg: 'var(--ailora-accent-amber)' };
    }
    return { bg: 'var(--ailora-surface-subtle)', fg: 'var(--ailora-text-muted)' };
  };

  const tone = detail ? statusTone(detail.status) : null;

  const timeline = detail
    ? (() => {
        const sent = formatMoment(detail.created_at, locale, timezone);
        if (detail.status === 'pending') {
          return detail.expires_at
            ? isEn
              ? `Sent ${sent} · you can answer until ${formatMoment(detail.expires_at, locale, timezone)}`
              : `${sent} 递出 · ${formatMoment(detail.expires_at, locale, timezone)} 前都可以回应`
            : isEn
              ? `Sent ${sent}`
              : `${sent} 递出`;
        }
        if (detail.decided_at) {
          return isEn
            ? `Sent ${sent} · settled ${formatMoment(detail.decided_at, locale, timezone)}`
            : `${sent} 递出 · ${formatMoment(detail.decided_at, locale, timezone)} 有了着落`;
        }
        if (detail.status === 'expired' && detail.expires_at) {
          return isEn
            ? `Sent ${sent} · expired ${formatMoment(detail.expires_at, locale, timezone)}`
            : `${sent} 递出 · ${formatMoment(detail.expires_at, locale, timezone)} 过了期限`;
        }
        return isEn ? `Sent ${sent}` : `${sent} 递出`;
      })()
    : '';

  const standaloneAnswers = detail
    ? humanizeAnswers(detail.answers, detail.selected_label, detail.selected_value, isEn)
    : [];

  const approvalScopeLabel = (scope: string): string => {
    if (scope === 'once') return isEn ? 'This once' : '仅这一次';
    if (scope === 'run') return isEn ? 'This task' : '这件事';
    if (scope === 'always') return isEn ? 'Ongoing' : '长期许可';
    return copy.unknownLabel;
  };
  const approvalRiskLabel = (risk: string): string => {
    if (risk === 'high') return isEn ? 'Important' : '要紧';
    if (risk === 'medium') return isEn ? 'Moderate' : '适中';
    if (risk === 'low') return isEn ? 'Light' : '轻';
    return copy.unknownLabel;
  };

  return (
    <dialog
      ref={ref}
      aria-label={detail?.title ?? copy.companionTabRequests}
      className="ailora-dialog ailora-dialog-request"
      onCancel={onDialogCancel}
      onClick={onClickBackdrop}
      {...dialogProps}
    >
      <div className="flex flex-col h-full min-h-0">
        <div
          className="flex items-start justify-between gap-3 px-6 py-4 shrink-0"
          style={{ borderBottom: '1px solid var(--ailora-border-subtle)' }}
        >
          <div className="min-w-0 space-y-1.5">
            {detail && tone ? (
              <span
                className="inline-flex items-center gap-1.5 rounded-full px-2.5 py-0.5 text-xs font-medium"
                style={{ background: tone.bg, color: tone.fg }}
              >
                {statusLabel(detail.status)}
              </span>
            ) : null}
            <h2 className="ailora-serif text-lg font-medium m-0 break-words">
              {detail?.title ?? (loading ? (isEn ? 'Opening…' : '正在翻看…') : '')}
            </h2>
            {detail?.subtitle ? (
              <p
                className="m-0 text-xs leading-relaxed"
                style={{ color: 'var(--ailora-text-secondary)' }}
              >
                {detail.subtitle}
              </p>
            ) : null}
          </div>
          <button
            type="button"
            onClick={onClose}
            aria-label={copy.closeLabel}
            className="icon-btn shrink-0"
          >
            <X size={18} aria-hidden="true" className="ailora-sig sig-close" />
          </button>
        </div>

        <SoftScrollArea
          shellClassName="request-detail-scroll-shell"
          className="request-detail-scroll px-6 py-5 space-y-5"
        >
          {loading && !detail ? (
            <div
              className="py-10 flex flex-col items-center gap-2 text-xs"
              style={{ color: 'var(--ailora-text-muted)' }}
            >
              <Loader2
                size={16}
                className="animate-spin motion-reduce:animate-none"
                aria-hidden="true"
              />
              <span>{isEn ? 'Opening the record…' : '正在翻看这张请示…'}</span>
            </div>
          ) : null}

          {detail ? (
            <>
              <div className="request-timeline">
                <Clock size={16} aria-hidden="true" />
                <span>{timeline}</span>
              </div>
              {detail.status === 'pending'
                ? (() => {
                    const waitHint = formatLongPendingHint(
                      detail.created_at,
                      effectiveNowMs,
                      locale,
                    );
                    return waitHint ? <div className="cp-wait-hint">{waitHint}</div> : null;
                  })()
                : null}

              {detail.plugin_card
                ? (() => {
                    const pc = detail.plugin_card;
                    const isComponent = pc.card_kind === 'plugin_component_approval';
                    const confirmLabel = isComponent
                      ? pc.approval_action === 'approve'
                        ? isEn
                          ? 'Approve component'
                          : '批准授权'
                        : isEn
                          ? 'Revoke approval'
                          : '撤销授权'
                      : pc.operation === 'install'
                        ? isEn
                          ? 'Install'
                          : '确认安装'
                        : pc.operation === 'remove'
                          ? isEn
                            ? 'Remove'
                            : '确认移除'
                          : pc.operation === 'set_enabled' ||
                              pc.operation === 'component_set_enabled'
                            ? pc.enabled
                              ? isEn
                                ? 'Enable'
                                : '确认启用'
                              : isEn
                                ? 'Disable'
                                : '确认禁用'
                            : isEn
                              ? 'Confirm'
                              : '确认';
                    const pending = detail.status === 'pending';
                    const componentTypeText = (type: string): string => {
                      if (type === 'skill') return isEn ? 'Skill' : '技能';
                      if (type === 'mcp') return isEn ? 'External tool' : '外部工具';
                      if (type === 'unsupported') return isEn ? 'Unsupported' : '不支持的内容';
                      return type;
                    };
                    const componentStatusText = (status: string): string => {
                      const zh: Record<string, string> = {
                        ready: '可用',
                        needs_approval: '待审批',
                        disabled: '已禁用',
                        invalid: '无效',
                        unsupported: '不支持',
                        quarantined: '已隔离',
                        unavailable: '暂不可用',
                        error: '出错',
                        pending: '待审批',
                        approved: '已批准',
                        revoked: '已撤销',
                        not_required: '无需审批',
                      };
                      const en: Record<string, string> = {
                        ready: 'Ready',
                        needs_approval: 'Needs approval',
                        disabled: 'Disabled',
                        invalid: 'Invalid',
                        unsupported: 'Unsupported',
                        quarantined: 'Quarantined',
                        unavailable: 'Unavailable',
                        error: 'Error',
                        pending: 'Pending',
                        approved: 'Approved',
                        revoked: 'Revoked',
                        not_required: 'No approval needed',
                      };
                      return (isEn ? en[status] : zh[status]) ?? status;
                    };
                    const decide = (decision: 'confirm' | 'cancel') => {
                      if (!onDecidePluginCard || actionBusy) return;
                      const cardId = detail.card_id ?? detail.id;
                      setActionBusy(true);
                      setActionError(null);
                      void onDecidePluginCard(detail.message_id, cardId, decision)
                        .catch((err) =>
                          setActionError(
                            err instanceof Error && err.message
                              ? err.message
                              : '操作没有完成，请稍后再试。',
                          ),
                        )
                        .finally(() => setActionBusy(false));
                    };
                    return (
                      <section
                        className="request-sheet space-y-3"
                        data-testid="plugin-card-detail-section"
                      >
                        <div className="request-section-label">
                          {isEn ? 'Plugin request' : '插件确认'}
                        </div>
                        {detail.subtitle ? (
                          <p className="request-body-text">{detail.subtitle}</p>
                        ) : null}
                        <div className="request-route">
                          <span className="request-chip">
                            {isComponent ? (isEn ? 'Component' : '组件') : isEn ? 'Plugin' : '插件'}
                          </span>
                          <span className="request-route-text">
                            {pc.display_name || pc.plugin_name || '—'}
                            {pc.source_type
                              ? ` · ${pc.source_type}${pc.source_ref ? ` · ${pc.source_ref}` : ''}`
                              : ''}
                          </span>
                        </div>
                        {isComponent ? (
                          <div className="slip-detail-list">
                            <div className="slip-detail-row">
                              <span className="slip-detail-label">
                                {isEn ? 'Component' : '组件'}
                              </span>
                              <span className="slip-detail-value">
                                {pc.component_display_name || pc.component_key} ·{' '}
                                {pc.component_type}/{pc.component_key}
                              </span>
                            </div>
                            {pc.scopes ? (
                              <div className="slip-detail-row">
                                <span className="slip-detail-label">{isEn ? 'Scope' : '范围'}</span>
                                <span className="slip-detail-value">
                                  {isEn ? 'Tools' : '工具'}：
                                  {pc.scopes.allowed_tools.join(', ') || '—'}
                                  {pc.scopes.egress_domains.length > 0
                                    ? ` · ${isEn ? 'Sites' : '站点'}：${pc.scopes.egress_domains.join(', ')}`
                                    : ''}
                                </span>
                              </div>
                            ) : null}
                            {pc.digest ? (
                              <div className="slip-detail-row">
                                <span className="slip-detail-label">sha256</span>
                                <span
                                  className="slip-detail-value settings-row-desc-mono"
                                  title={pc.digest}
                                >
                                  {pc.digest.slice(0, 16)}…
                                </span>
                              </div>
                            ) : null}
                          </div>
                        ) : null}
                        {pc.component ? (
                          <div className="settings-list-row">
                            <span className="settings-list-label">
                              <span>
                                {String(
                                  pc.component['display_name'] ??
                                    pc.component['component_key'] ??
                                    '',
                                )}
                              </span>
                              <span className="settings-row-desc" style={{ display: 'block' }}>
                                {[
                                  componentTypeText(String(pc.component['component_type'] ?? '')),
                                  componentStatusText(String(pc.component['status'] ?? '')),
                                  pc.component['mcp'] &&
                                  typeof pc.component['mcp'] === 'object' &&
                                  typeof (pc.component['mcp'] as Record<string, unknown>)[
                                    'default_risk_tier'
                                  ] === 'string'
                                    ? isEn
                                      ? `risk: ${String((pc.component['mcp'] as Record<string, unknown>)['default_risk_tier'])}`
                                      : `风险：${
                                          (pc.component['mcp'] as Record<string, unknown>)[
                                            'default_risk_tier'
                                          ] === 'high'
                                            ? '高'
                                            : (pc.component['mcp'] as Record<string, unknown>)[
                                                  'default_risk_tier'
                                                ] === 'low'
                                              ? '轻'
                                              : '适中'
                                        }`
                                    : '',
                                ]
                                  .filter(Boolean)
                                  .join(' · ')}
                              </span>
                            </span>
                          </div>
                        ) : null}
                        {!isComponent && (pc.components?.length ?? 0) > 0 ? (
                          <ul className="settings-list">
                            {(pc.components ?? []).map((comp, index) => (
                              <li
                                key={`${String(comp['component_key'] ?? '')}:${index}`}
                                className="settings-list-row"
                              >
                                <span className="settings-list-label">
                                  <span>
                                    {String(comp['display_name'] ?? comp['component_key'] ?? '')}
                                  </span>
                                  <span className="settings-row-desc" style={{ display: 'block' }}>
                                    {[
                                      componentTypeText(String(comp['component_type'] ?? '')),
                                      componentStatusText(String(comp['status'] ?? '')),
                                    ]
                                      .filter(Boolean)
                                      .join(' · ')}
                                  </span>
                                </span>
                              </li>
                            ))}
                          </ul>
                        ) : null}
                        {(pc.warnings?.length ?? 0) > 0 ? (
                          <p className="settings-row-desc">
                            {isEn ? 'Warnings: ' : '提示：'}
                            {(pc.warnings ?? []).join(' · ')}
                          </p>
                        ) : null}
                        {actionError ? (
                          <div className="cp-decision-error" role="alert">
                            {actionError}
                          </div>
                        ) : null}
                        {pending && onDecidePluginCard ? (
                          <div className="flex items-center gap-2 flex-wrap">
                            <button
                              type="button"
                              className="slip-btn slip-btn-primary"
                              disabled={actionBusy}
                              onClick={() => decide('confirm')}
                            >
                              {confirmLabel}
                            </button>
                            <button
                              type="button"
                              className="slip-btn slip-btn-quiet"
                              disabled={actionBusy}
                              onClick={() => decide('cancel')}
                            >
                              {isEn ? 'Cancel' : '取消'}
                            </button>
                          </div>
                        ) : pending ? (
                          <div className="request-empty-answer">
                            {isEn ? 'Respond in the dialogue.' : '请回到对话里回应。'}
                          </div>
                        ) : null}
                      </section>
                    );
                  })()
                : null}

              {detail.checkpoint ? (
                <section
                  className="request-sheet space-y-3"
                  data-testid="checkpoint-detail-section"
                >
                  <div className="request-section-label">
                    {isEn ? 'Human checkpoint' : '人工确认'}
                  </div>
                  <CheckpointDetailSection
                    checkpoint={detail.checkpoint}
                    locale={locale}
                    timezone={timezone}
                    nowMs={effectiveNowMs}
                    busy={actionBusy}
                    error={actionError}
                    onDecide={
                      detail.checkpoint.status === 'pending'
                        ? (decision, comment) =>
                            void runCheckpointDecision(detail.checkpoint!.id, decision, comment)
                        : undefined
                    }
                    onOpenAttachment={onOpenAttachment}
                  />
                </section>
              ) : null}

              {detail.questions.length > 0 ? (
                <section className="space-y-3">
                  {detail.questions.map((q) => {
                    const singleQuestion = detail.questions.length === 1;
                    const { values, display } = resolveQuestionAnswer(
                      q,
                      detail.answers,
                      singleQuestion,
                      detail.selected_label,
                      detail.selected_value,
                      isEn,
                    );
                    const answered = display.length > 0;
                    const options = q.options ?? [];
                    const chosenMatches = (label: string, id: string) =>
                      values.some((v) => v === id || v === label);
                    const isChoice = q.kind !== 'text' && options.length > 0;
                    return (
                      <div key={q.id} className="request-sheet">
                        <div className="ailora-serif request-question-prompt">{q.prompt}</div>
                        {answered ? (
                          <div className="request-answer">
                            <span className="request-answer-mark" aria-hidden="true">
                              <Check size={16} weight="bold" aria-hidden="true" />
                            </span>
                            <span className="min-w-0 flex-1">
                              <span className="request-answer-caption">
                                {q.kind === 'text'
                                  ? isEn
                                    ? 'You wrote'
                                    : '你写的是'
                                  : isEn
                                    ? 'You chose'
                                    : '你选的是'}
                              </span>
                              <span className="request-answer-text">
                                {display.join(isEn ? ', ' : '、')}
                              </span>
                            </span>
                          </div>
                        ) : (
                          <div className="request-empty-answer">
                            {isEn ? 'No answer was left here.' : '这里没有留下回答'}
                          </div>
                        )}
                        {isChoice && options.length > 0 ? (
                          answered ? (
                            <details className="request-fold">
                              <summary>
                                {isEn ? 'See the other options' : '看看当时还有哪些可选'}
                                <ChevronDown size={16} aria-hidden="true" />
                              </summary>
                              <ul className="request-option-list">
                                {options.map((opt) => {
                                  const chosen = chosenMatches(opt.label, opt.id);
                                  return (
                                    <li
                                      key={opt.id}
                                      data-selected={chosen ? 'true' : 'false'}
                                      className="request-option"
                                    >
                                      <span className="request-option-dot" aria-hidden="true">
                                        {chosen ? (
                                          <Check size={16} weight="bold" aria-hidden="true" />
                                        ) : null}
                                      </span>
                                      <span className="min-w-0 flex-1">
                                        <span className={chosen ? 'font-medium' : ''}>
                                          {opt.label}
                                        </span>
                                        {opt.meta ? (
                                          <span className="request-option-meta">{opt.meta}</span>
                                        ) : null}
                                      </span>
                                    </li>
                                  );
                                })}
                              </ul>
                            </details>
                          ) : (
                            <ul className="request-option-list">
                              {options.map((opt) => (
                                <li key={opt.id} data-selected="false" className="request-option">
                                  <span className="request-option-dot" aria-hidden="true" />
                                  <span className="min-w-0 flex-1">
                                    <span>{opt.label}</span>
                                    {opt.meta ? (
                                      <span className="request-option-meta">{opt.meta}</span>
                                    ) : null}
                                  </span>
                                </li>
                              ))}
                            </ul>
                          )
                        ) : null}
                      </div>
                    );
                  })}
                </section>
              ) : standaloneAnswers.length > 0 ? (
                <section className="request-sheet">
                  <div className="request-section-label">
                    {isEn ? 'What you left' : '你留下的回答'}
                  </div>
                  <div className="request-answer-text">
                    {standaloneAnswers.join(isEn ? '; ' : '；')}
                  </div>
                </section>
              ) : detail.answers ? (
                <section className="request-sheet">
                  <div className="request-empty-answer">
                    {isEn ? 'No readable answer was recorded.' : '这里没有留下可读的回答'}
                  </div>
                </section>
              ) : null}

              {detail.approval ? (
                <section className="request-sheet space-y-3">
                  <div className="flex items-center gap-2 request-section-label">
                    <ShieldAlert
                      size={16}
                      aria-hidden="true"
                      style={{ color: 'var(--ailora-accent-amber)' }}
                    />
                    <span>{isEn ? 'What this allowed' : '这张请示允许的事'}</span>
                  </div>
                  <div className="request-route">
                    <span className="request-chip">
                      {approvalScopeLabel(detail.approval.scope)}
                    </span>
                    <span className="request-chip">
                      {approvalRiskLabel(detail.approval.risk_tier)}
                    </span>
                    <span className="request-route-text">
                      {isEn ? 'via' : '经由'} {connectorLabel(detail.approval.connector, isEn)}
                      {detail.approval.destination
                        ? ` · ${isEn ? 'to' : '去向'} ${destinationLabel(
                            detail.approval.destination,
                            detail.approval.connector,
                            detail.approval.use_case,
                            isEn,
                            detail.approval.destination_label_zh,
                            detail.approval.destination_label_en,
                          )}`
                        : ''}
                    </span>
                  </div>
                  {detail.approval.action_summary || detail.action_summary ? (
                    <p className="slip-action-summary" data-testid="request-action-summary">
                      {detail.approval.action_summary ?? detail.action_summary}
                    </p>
                  ) : null}
                  {detail.approval.risk_reason || detail.risk_reason ? (
                    <p className="request-body-text" data-testid="request-risk-reason">
                      {detail.approval.risk_reason ?? detail.risk_reason}
                    </p>
                  ) : null}
                  {detail.approval.impact_summary &&
                  detail.approval.impact_summary !== detail.title &&
                  detail.approval.impact_summary !==
                    (detail.approval.action_summary ?? detail.action_summary) ? (
                    <p className="request-body-text">{detail.approval.impact_summary}</p>
                  ) : null}
                  {detail.approval.script_preview ? (
                    <details className="request-fold">
                      <summary>
                        {isEn ? 'See the exact action' : '看看具体要做什么'}
                        <ChevronDown size={16} aria-hidden="true" />
                      </summary>
                      <pre className="request-code">{detail.approval.script_preview}</pre>
                    </details>
                  ) : null}
                  {detail.approval.dismissed_at ? (
                    <div className="request-empty-answer">
                      {isEn
                        ? 'Ignored — no permission was granted or consumed.'
                        : '已忽略，没有授权或消耗任何额度。'}
                    </div>
                  ) : null}
                  {detail.status === 'expired' ||
                  detail.approval.status === 'expired' ||
                  Boolean(detail.approval.dismissed_at) ? (
                    <div className="space-y-2">
                      {!detail.approval.dismissed_at ? (
                        <p className="request-body-text">
                          {isEn
                            ? 'This confirmation has expired. Reissue it for a fresh 15 minutes, or ignore it.'
                            : '这张确认已经过期。可以重新发起（新的 15 分钟有效期），或者忽略它。'}
                        </p>
                      ) : null}
                      {actionError ? (
                        <div className="cp-decision-error" role="alert">
                          {actionError}
                        </div>
                      ) : null}
                      <div className="flex items-center gap-2 flex-wrap">
                        {onReissueApproval ? (
                          <button
                            type="button"
                            className="slip-btn slip-btn-primary"
                            disabled={actionBusy}
                            onClick={() =>
                              void runApprovalLifecycle(() =>
                                onReissueApproval(detail.approval!.id),
                              )
                            }
                          >
                            {actionBusy
                              ? isEn
                                ? 'Reissuing…'
                                : '正在重新发起…'
                              : isEn
                                ? 'Reissue'
                                : '重新发起'}
                          </button>
                        ) : null}
                        {!detail.approval.dismissed_at && onDismissApproval ? (
                          <button
                            type="button"
                            className="slip-btn slip-btn-quiet"
                            disabled={actionBusy}
                            onClick={() =>
                              void runApprovalLifecycle(() =>
                                onDismissApproval(detail.approval!.id),
                              )
                            }
                          >
                            {isEn ? 'Ignore' : '忽略'}
                          </button>
                        ) : null}
                      </div>
                    </div>
                  ) : null}
                </section>
              ) : null}

              {detail.elicitation ? (
                <section
                  className="request-sheet space-y-3"
                  data-testid="elicitation-detail-section"
                >
                  <div className="request-section-label">
                    {isEn ? 'External tool request' : '外部工具请求补充信息'}
                  </div>
                  <p className="request-body-text">{detail.elicitation.message}</p>
                  <div className="request-route">
                    <span className="request-chip">{detail.elicitation.mode}</span>
                    <span className="request-route-text">
                      {[
                        detail.elicitation.server_name || detail.elicitation.server_id,
                        detail.elicitation.tool_name,
                      ]
                        .filter(Boolean)
                        .join(' · ')}
                    </span>
                  </div>
                  {detail.elicitation.mode === 'url' && detail.elicitation.url ? (
                    <p className="request-body-text">
                      <span className="settings-row-desc-mono">{detail.elicitation.url}</span>
                    </p>
                  ) : null}
                  {detail.status === 'pending' &&
                  detail.approval?.status === 'pending' &&
                  !detail.elicitation.consumed ? (
                    (() => {
                      const schema = detail.elicitation.requested_schema;
                      const draft =
                        elicitationDrafts[detail.id] ?? initialElicitationValues(schema);
                      const errors = validateElicitationValues(schema, draft, locale);
                      const cleanContent = cleanElicitationValues(schema, draft);
                      const hasFields = Object.keys(schema.properties ?? {}).length > 0;
                      const approvalId = detail.approval?.id;
                      return (
                        <>
                          {hasFields ? (
                            <ElicitationFields
                              schema={schema}
                              values={draft}
                              onChange={(next) =>
                                setElicitationDrafts((prev) => ({
                                  ...prev,
                                  [detail.id]: next,
                                }))
                              }
                              disabled={actionBusy}
                              locale={locale}
                            />
                          ) : null}
                          {errors.length > 0 ? (
                            <div className="cp-decision-error" role="status">
                              {errors.join(isEn ? '; ' : '；')}
                            </div>
                          ) : null}
                          {actionError ? (
                            <div className="cp-decision-error" role="alert">
                              {actionError}
                            </div>
                          ) : null}
                          {onDecideApproval ? (
                            <div className="flex items-center gap-2 flex-wrap">
                              <button
                                type="button"
                                className="slip-btn slip-btn-primary"
                                disabled={actionBusy || errors.length > 0}
                                onClick={() => {
                                  if (!onDecideApproval || actionBusy || !approvalId) return;
                                  const decider = onDecideApproval;
                                  const targetId = approvalId;
                                  setActionBusy(true);
                                  setActionError(null);
                                  void decider(targetId, 'approved', {
                                    elicitationContent: cleanContent,
                                  })
                                    .catch((err) =>
                                      setActionError(
                                        err instanceof Error && err.message
                                          ? err.message
                                          : '操作没有完成，请稍后再试。',
                                      ),
                                    )
                                    .finally(() => setActionBusy(false));
                                }}
                              >
                                {actionBusy
                                  ? isEn
                                    ? 'Sending…'
                                    : '正在回应…'
                                  : isEn
                                    ? 'Approve and continue'
                                    : '批准并继续'}
                              </button>
                              <button
                                type="button"
                                className="slip-btn slip-btn-secondary"
                                disabled={actionBusy}
                                onClick={() => {
                                  if (!onDecideApproval || actionBusy || !approvalId) return;
                                  const decider = onDecideApproval;
                                  const targetId = approvalId;
                                  setActionBusy(true);
                                  setActionError(null);
                                  void decider(targetId, 'denied')
                                    .catch((err) =>
                                      setActionError(
                                        err instanceof Error && err.message
                                          ? err.message
                                          : '操作没有完成，请稍后再试。',
                                      ),
                                    )
                                    .finally(() => setActionBusy(false));
                                }}
                              >
                                {isEn ? 'Decline' : '拒绝'}
                              </button>
                              {onDismissApproval ? (
                                <button
                                  type="button"
                                  className="slip-btn slip-btn-quiet"
                                  disabled={actionBusy}
                                  onClick={() =>
                                    void runApprovalLifecycle(() => {
                                      if (approvalId) return onDismissApproval(approvalId);
                                      return Promise.resolve();
                                    })
                                  }
                                >
                                  {isEn ? 'Cancel' : '取消'}
                                </button>
                              ) : null}
                            </div>
                          ) : null}
                        </>
                      );
                    })()
                  ) : (
                    <div className="request-empty-answer">
                      {isEn ? 'This request has been settled.' : '这条补充信息请求已有结果。'}
                    </div>
                  )}
                </section>
              ) : null}

              {detail.proposal ? (
                <section className="request-sheet space-y-3">
                  <div className="flex items-center gap-2 request-section-label">
                    <FileDiff
                      size={16}
                      aria-hidden="true"
                      style={{ color: 'var(--ailora-accent-indigo)' }}
                    />
                    <span>
                      {detail.proposal.doc_key === 'SOUL.md'
                        ? isEn
                          ? 'A note on nature'
                          : '关于「心性」的修改'
                        : detail.proposal.doc_key === 'USER.md'
                          ? isEn
                            ? 'A note about you'
                            : '关于「关于你」的修改'
                          : isEn
                            ? 'A note on self'
                            : '关于「自述」的修改'}
                    </span>
                  </div>
                  {detail.proposal.reason_md ? (
                    <p className="request-body-text">{detail.proposal.reason_md}</p>
                  ) : null}
                  <div className="request-diff" aria-label={isEn ? 'Proposed changes' : '改动预览'}>
                    {diffLines(detail.proposal.diff_md).map((line, idx) => (
                      <div key={`diff-${idx}`} className="request-diff-line" data-kind={line.kind}>
                        <span className="request-diff-sign" aria-hidden="true">
                          {line.kind === 'add'
                            ? '+'
                            : line.kind === 'del'
                              ? '−'
                              : line.kind === 'meta'
                                ? ''
                                : ' '}
                        </span>
                        <span className="min-w-0 flex-1">{line.text}</span>
                      </div>
                    ))}
                  </div>
                  {detail.proposal.status === 'pending' && onDecideProposal ? (
                    <div className="flex items-center gap-2">
                      <button
                        type="button"
                        onClick={() =>
                          void onDecideProposal(detail.proposal!.id, 'approve').catch(
                            () => undefined,
                          )
                        }
                        className="slip-btn slip-btn-primary"
                      >
                        {isEn ? 'Approve change' : '同意修改'}
                      </button>
                      <button
                        type="button"
                        onClick={() =>
                          void onDecideProposal(detail.proposal!.id, 'reject').catch(
                            () => undefined,
                          )
                        }
                        className="slip-btn slip-btn-secondary"
                      >
                        {isEn ? 'Keep as is' : '暂不改动'}
                      </button>
                    </div>
                  ) : (
                    <div className="request-empty-answer">
                      {statusLabel(detail.proposal.status as RequestEntry['status'])}
                    </div>
                  )}
                </section>
              ) : null}

              {detail.run && onOpenRun ? (
                <button
                  type="button"
                  onClick={() => onOpenRun(detail.run!.id)}
                  className="request-link-row"
                >
                  <span className="min-w-0">
                    <span className="request-link-label">
                      {isEn ? 'Linked task' : '关联的事情'}
                    </span>
                    <span className="request-link-title">{detail.run.title}</span>
                  </span>
                  <ChevronRight size={16} aria-hidden="true" />
                </button>
              ) : null}

              {detail.status === 'pending' &&
              detail.message_id &&
              detail.thread_id &&
              onJumpToThread ? (
                <button
                  type="button"
                  onClick={() => {
                    onClose();
                    onJumpToThread(detail.thread_id, detail.message_id);
                  }}
                  className="request-back-btn"
                >
                  {isEn ? 'Back to dialogue' : '回到对话里回应'}
                </button>
              ) : null}

              {detail.status !== 'pending' ? (
                <div className="request-settled-note">
                  <AlertCircle size={16} aria-hidden="true" />
                  <span>
                    {isEn
                      ? 'Settled — the slip left the dialogue and the record stays here.'
                      : '已经落定，案上的卡片收回，记录留在这里。'}
                  </span>
                </div>
              ) : null}
            </>
          ) : null}
        </SoftScrollArea>
      </div>
    </dialog>
  );
}

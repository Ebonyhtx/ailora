import { LoaderCircle as Loader2 } from 'lucide-react';
import {
  AnimatedBadgeAlert as AlertCircle,
  AnimatedCheck as Check,
  AnimatedChevronDown as ChevronDown,
  AnimatedChevronRight as ChevronRight,
  AnimatedClock as Clock,
  AnimatedGitCompare as FileDiff,
  AnimatedBadgeAlert as ShieldAlert,
  AnimatedX as X,
} from './motion/icons/index.js';
import { useState } from 'react';
import type { InteractionQuestion } from '@ailora/protocol';
import type { CopyBundle } from '../lib/i18n.js';
import {
  formatChatCopy,
  formatRiskTier,
  pickLocalizedLabel,
  type ChatCopy,
} from '../lib/copy/chat.js';
import { Badge } from './ui/badge.js';
import {
  Disclosure,
  DisclosureContent,
  DisclosureTrigger,
} from './motion-primitives/disclosure.js';
import { useAiloraDialog } from './ui/useAiloraDialog.js';
import type {
  LocaleCode,
  PluginCardDecideOptions,
  PluginCardDetail,
  RequestDetailPayload,
  RequestEntry,
} from '../lib/types.js';
import { SoftScrollArea } from './SoftScroll.js';
import { CheckpointDetailSection, type CheckpointDecision } from './CheckpointCard.js';
import {
  describePluginScopeCapabilities,
  extractPluginHookIsolationNotices,
  extractPluginSuggestedPermissions,
} from './chat/slips/SlipCards.js';
import { formatLongPendingHint } from '../lib/request-queue.js';
import { formatApprovalProvenance } from '../lib/approval-provenance.js';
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
    | ((
        messageId: string,
        cardId: string,
        decision: 'confirm' | 'cancel',
        options?: PluginCardDecideOptions,
      ) => Promise<void>)
    | undefined;
  readonly onOpenAttachment?: ((libraryItemId: string) => void) | undefined;
  readonly nowMs?: number | undefined;
}

/** Internal decision enum values are always shown as the same human phrases used on slips. */
function scalarText(raw: unknown, copy: ChatCopy): string | null {
  if (typeof raw === 'string') {
    const trimmed = raw.trim();
    if (!trimmed) return null;
    return copy.answerValueLabels[trimmed] ?? trimmed;
  }
  if (typeof raw === 'number') return String(raw);
  if (typeof raw === 'boolean') return raw ? copy.yes : copy.no;
  return null;
}

function rawScalarText(raw: unknown, copy: ChatCopy): string | null {
  if (typeof raw === 'string') return raw.trim() ? raw.trim() : null;
  if (typeof raw === 'number') return String(raw);
  if (typeof raw === 'boolean') return raw ? copy.yes : copy.no;
  return null;
}

function collectAnswerValues(raw: unknown, copy: ChatCopy): string[] {
  const scalar = scalarText(raw, copy);
  if (scalar !== null) return [scalar];
  if (Array.isArray(raw)) return raw.flatMap((item) => collectAnswerValues(item, copy));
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
      const found = collectAnswerValues(val, copy);
      if (found.length > 0) return found;
    }
    return Object.values(obj).flatMap((item) => collectAnswerValues(item, copy));
  }
  return [];
}

function collectRawAnswerValues(raw: unknown, copy: ChatCopy): string[] {
  const scalar = rawScalarText(raw, copy);
  if (scalar !== null) return [scalar];
  if (Array.isArray(raw)) return raw.flatMap((item) => collectRawAnswerValues(item, copy));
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
      const found = collectRawAnswerValues(val, copy);
      if (found.length > 0) return found;
    }
    return Object.values(obj).flatMap((item) => collectRawAnswerValues(item, copy));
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
  selectedLabel: unknown,
  selectedValue: unknown,
  copy: ChatCopy,
): string[] {
  const topLabel = scalarText(selectedLabel, copy);
  if (topLabel) return [topLabel];
  if (!answers) {
    const topValue = scalarText(selectedValue, copy);
    if (topValue) return [topValue];
  }
  if (!answers || typeof answers !== 'object' || Array.isArray(answers)) {
    return collectAnswerValues(answers, copy);
  }
  const obj = answers as Record<string, unknown>;
  const objLabel = scalarText(obj['selected_label'], copy);
  if (objLabel) return [objLabel];
  const objValue = scalarText(obj['selected_value'], copy);
  if (objValue) return [objValue];
  const entries = Object.entries(obj).filter(
    ([, value]) => value !== null && value !== undefined && value !== '',
  );
  if (entries.length === 0) return [];
  if (entries.length === 1) {
    const [key, value] = entries[0]!;
    const text = collectAnswerValues(value, copy).join(copy.listSeparator);
    if (!text) return [];
    const label = copy.answerKeyLabels[key];
    if (label) return [`${label}${copy.answerKeyValueSeparator}${text}`];
    return [text];
  }
  return entries
    .map(([key, value]) => {
      const text = collectAnswerValues(value, copy).join(copy.listSeparator);
      if (!text) return '';
      const label = copy.answerKeyLabels[key] ?? key.replace(/_/g, ' ');
      return `${label}${copy.answerKeyValueSeparator}${text}`;
    })
    .filter((line) => line.length > 0);
}

function resolveQuestionAnswer(
  q: InteractionQuestion,
  answers: unknown,
  singleQuestion: boolean,
  selectedLabel: unknown,
  selectedValue: unknown,
  copy: ChatCopy,
): { readonly values: string[]; readonly display: string[]; readonly raw: unknown } {
  const raw = rawAnswerForQuestion(answers, q.id, singleQuestion);
  const values = collectRawAnswerValues(raw, copy);
  if (values.length === 0 && singleQuestion && typeof selectedValue === 'string') {
    const rawSelected = selectedValue.trim();
    if (rawSelected) values.push(rawSelected);
  }
  const optionLabel = new Map((q.options ?? []).map((opt) => [opt.id, opt.label] as const));
  const display = values.map((value) => scalarText(optionLabel.get(value) ?? value, copy) ?? value);
  if (display.length === 0) {
    const label = scalarText(selectedLabel, copy);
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
    return new Intl.DateTimeFormat(locale, {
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

function connectorLabel(connector: string, copy: ChatCopy): string {
  const key = connector.trim().toLowerCase();
  if (key.startsWith('mcp:')) return copy.connectorExternalTool;
  return copy.connectorLabels[key] ?? copy.connectorFallbackTool;
}

function destinationLabel(
  destination: string,
  connector: string,
  useCase: string,
  copy: ChatCopy,
  labelZh?: string,
  labelEn?: string,
): string {
  const value = destination.trim();
  if (!value) return '';
  if (useCase === 'worker_package_install') {
    return pickLocalizedLabel(copy, labelZh, labelEn) ?? value;
  }
  if (connector.trim().toLowerCase() === 'sandbox' || /^tasks\/[A-Za-z0-9_-]+/i.test(value)) {
    return copy.workspaceDestination;
  }
  if (value.startsWith('cred://')) return copy.storedCredential;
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

function PluginCardDetailSection({
  detail,
  pc,
  copy,
  actionBusy,
  actionError,
  onDecide,
}: {
  readonly detail: RequestDetailPayload;
  readonly pc: PluginCardDetail;
  readonly copy: CopyBundle;
  readonly actionBusy: boolean;
  readonly actionError: string | null;
  readonly onDecide?:
    ((decision: 'confirm' | 'cancel', options?: PluginCardDecideOptions) => void) | undefined;
}) {
  const isComponent = pc.card_kind === 'plugin_component_approval';
  const confirmLabel = isComponent
    ? pc.approval_action === 'approve'
      ? copy.chat.approveComponent
      : copy.chat.revokeApproval
    : pc.operation === 'install' || pc.operation === 'install_skill'
      ? copy.chat.pluginInstall
      : pc.operation === 'remove'
        ? copy.chat.pluginRemove
        : pc.operation === 'set_enabled' || pc.operation === 'component_set_enabled'
          ? pc.enabled
            ? copy.chat.pluginEnable
            : copy.chat.pluginDisable
          : copy.chat.pluginConfirm;
  const pending = detail.status === 'pending';
  const componentTypeText = (type: string): string =>
    copy.chat.pluginComponentTypeLabels[type] ?? type;
  const componentStatusText = (status: string): string =>
    copy.chat.pluginComponentStatusLabels[status] ?? status;

  const rawPc = pc as unknown as Readonly<Record<string, unknown>>;
  const allComponents = [...(pc.components ?? []), ...(pc.component ? [pc.component] : [])];
  const hookIsolationNotices = extractPluginHookIsolationNotices(rawPc, allComponents);
  const suggestedPermissions =
    pc.operation === 'install' || pc.operation === 'install_skill'
      ? extractPluginSuggestedPermissions(rawPc)
      : null;
  const [grantSandboxShell, setGrantSandboxShell] = useState(
    Boolean(suggestedPermissions?.sandbox_shell),
  );
  const [grantEgress, setGrantEgress] = useState(
    Boolean(suggestedPermissions && suggestedPermissions.egress_domains.length > 0),
  );

  const scopeSummary = describePluginScopeCapabilities(
    pc.scopes as unknown as Readonly<Record<string, unknown>> | null | undefined,
    copy.chat,
  );

  const renderComponentRow = (comp: Readonly<Record<string, unknown>>, key: string) => {
    const compType = String(comp['component_type'] ?? '');
    const hostHookDisabled =
      compType === 'hook' &&
      (comp['host_command_disabled'] === true ||
        comp['hook_isolation_status'] === 'host_command_disabled');
    const hookNotice = typeof comp['isolation_notice'] === 'string' ? comp['isolation_notice'] : '';
    const egress = Array.isArray(comp['egress_domains'])
      ? (comp['egress_domains'] as unknown[]).filter((v): v is string => typeof v === 'string')
      : [];
    return (
      <li key={key} className="settings-list-row">
        <span className="settings-list-label">
          <span>{String(comp['display_name'] ?? comp['component_key'] ?? '')}</span>
          <span className="settings-row-desc" style={{ display: 'block' }}>
            {[
              componentTypeText(compType),
              hostHookDisabled
                ? copy.chat.pluginHookHostDisabledTag
                : componentStatusText(String(comp['status'] ?? '')),
              comp['mcp'] &&
              typeof comp['mcp'] === 'object' &&
              typeof (comp['mcp'] as Record<string, unknown>)['default_risk_tier'] === 'string'
                ? `${copy.chat.riskLabelPrefix}${formatRiskTier(
                    String((comp['mcp'] as Record<string, unknown>)['default_risk_tier']),
                    copy.chat,
                  )}`
                : '',
            ]
              .filter(Boolean)
              .join(' · ')}
          </span>
          {egress.length > 0 ? (
            <span className="settings-row-desc" style={{ display: 'block' }}>
              {copy.chat.sitesPrefix}
              {egress.join(', ')}
            </span>
          ) : null}
          {hookNotice ? (
            <span className="settings-row-desc settings-plugin-error" style={{ display: 'block' }}>
              {hookNotice}
            </span>
          ) : null}
        </span>
      </li>
    );
  };

  const handleConfirm = () => {
    if (!onDecide) return;
    if (suggestedPermissions) {
      onDecide('confirm', {
        approve_sandbox_shell: suggestedPermissions.sandbox_shell ? grantSandboxShell : false,
        approved_egress_domains:
          grantEgress && suggestedPermissions.egress_domains.length > 0
            ? [...suggestedPermissions.egress_domains]
            : [],
      });
      return;
    }
    onDecide('confirm');
  };

  return (
    <section className="request-sheet space-y-3" data-testid="plugin-card-detail-section">
      <div className="request-section-label">{copy.chat.pluginRequestSection}</div>
      {detail.subtitle ? <p className="request-body-text">{detail.subtitle}</p> : null}
      <div className="request-route">
        <span className="request-chip">
          {isComponent ? copy.chat.labelComponent : copy.chat.labelPlugin}
        </span>
        <span className="request-route-text">
          {pc.display_name || pc.plugin_name || '—'}
          {pc.source_type
            ? ` · ${pc.source_type}${pc.source_ref ? ` · ${pc.source_ref}` : ''}`
            : ''}
        </span>
      </div>
      {pc.archive_sha256 ? (
        <div className="slip-detail-list">
          <div className="slip-detail-row">
            <span className="slip-detail-label">sha256</span>
            <span className="slip-detail-value settings-row-desc-mono" title={pc.archive_sha256}>
              {pc.archive_sha256.slice(0, 16)}…
            </span>
          </div>
        </div>
      ) : null}
      {isComponent ? (
        <div className="slip-detail-list">
          <div className="slip-detail-row">
            <span className="slip-detail-label">{copy.chat.labelComponent}</span>
            <span className="slip-detail-value">
              {pc.component_display_name || pc.component_key} ·{' '}
              {componentTypeText(pc.component_type ?? '')}/{pc.component_key}
            </span>
          </div>
          {scopeSummary ? (
            <div className="slip-detail-row">
              <span className="slip-detail-label">{copy.chat.labelScope}</span>
              <span className="slip-detail-value">{scopeSummary}</span>
            </div>
          ) : null}
          {pc.digest ? (
            <div className="slip-detail-row">
              <span className="slip-detail-label">sha256</span>
              <span className="slip-detail-value settings-row-desc-mono" title={pc.digest}>
                {pc.digest.slice(0, 16)}…
              </span>
            </div>
          ) : null}
        </div>
      ) : scopeSummary ? (
        <div className="slip-detail-list">
          <div className="slip-detail-row">
            <span className="slip-detail-label">{copy.chat.labelScope}</span>
            <span className="slip-detail-value">{scopeSummary}</span>
          </div>
        </div>
      ) : null}
      {hookIsolationNotices.length > 0 ? (
        <div className="slip-trust-section" role="note" data-testid="plugin-card-hook-isolation">
          <div className="slip-detail-label settings-plugin-error">
            {copy.chat.pluginHookIsolationTitle}
          </div>
          <ul className="slip-trust-list">
            {hookIsolationNotices.map((notice) => (
              <li key={notice.hook_key}>
                <strong>{notice.display_name}</strong>: {notice.isolation_notice}
              </li>
            ))}
          </ul>
        </div>
      ) : null}
      {suggestedPermissions ? (
        <div className="slip-trust-section" data-testid="plugin-card-suggested-permissions">
          <div className="slip-detail-label">{copy.chat.pluginSuggestedPermissionsTitle}</div>
          {suggestedPermissions.sandbox_shell ? (
            <label className="settings-list-row">
              <input
                type="checkbox"
                checked={grantSandboxShell}
                disabled={actionBusy || !pending}
                onChange={(e) => setGrantSandboxShell(e.target.checked)}
              />
              <span>{copy.chat.pluginSuggestedSandboxShell}</span>
            </label>
          ) : null}
          {suggestedPermissions.egress_domains.length > 0 ? (
            <label className="settings-list-row">
              <input
                type="checkbox"
                checked={grantEgress}
                disabled={actionBusy || !pending}
                onChange={(e) => setGrantEgress(e.target.checked)}
              />
              <span>
                {copy.chat.pluginSuggestedEgressPrefix}
                {suggestedPermissions.egress_domains.join(', ')}
              </span>
            </label>
          ) : null}
          {suggestedPermissions.reasons.length > 0 ? (
            <ul className="slip-trust-list">
              {suggestedPermissions.reasons.map((reason) => (
                <li key={reason}>{reason}</li>
              ))}
            </ul>
          ) : null}
        </div>
      ) : null}
      {pc.component ? (
        <ul className="settings-list">
          {renderComponentRow(
            pc.component,
            `single:${String(pc.component['component_key'] ?? '')}`,
          )}
        </ul>
      ) : null}
      {!isComponent && (pc.components?.length ?? 0) > 0 ? (
        <ul className="settings-list">
          {(pc.components ?? []).map((comp, index) =>
            renderComponentRow(comp, `${String(comp['component_key'] ?? '')}:${index}`),
          )}
        </ul>
      ) : null}
      {(pc.warnings?.length ?? 0) > 0 ? (
        <p className="settings-row-desc">
          {copy.chat.warningsPrefix}
          {(pc.warnings ?? []).join(' · ')}
        </p>
      ) : null}
      {actionError ? (
        <div className="cp-decision-error" role="alert">
          {actionError}
        </div>
      ) : null}
      {pending && onDecide ? (
        <div className="flex items-center gap-2 flex-wrap">
          <button
            type="button"
            className="slip-btn slip-btn-primary"
            disabled={actionBusy}
            onClick={handleConfirm}
          >
            {confirmLabel}
          </button>
          <button
            type="button"
            className="slip-btn slip-btn-quiet"
            disabled={actionBusy}
            onClick={() => onDecide('cancel')}
          >
            {copy.cancelAction}
          </button>
        </div>
      ) : pending ? (
        <div className="request-empty-answer">{copy.chat.respondInDialogue}</div>
      ) : null}
    </section>
  );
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
      setActionError(err instanceof Error && err.message ? err.message : copy.chat.actionFailed);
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
      setActionError(err instanceof Error && err.message ? err.message : copy.chat.actionFailed);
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
            ? formatChatCopy(copy.chat.timelinePendingWithExpiry, {
                sent,
                until: formatMoment(detail.expires_at, locale, timezone),
              })
            : formatChatCopy(copy.chat.timelineSent, { sent });
        }
        if (detail.decided_at) {
          return formatChatCopy(copy.chat.timelineDecided, {
            sent,
            decided: formatMoment(detail.decided_at, locale, timezone),
          });
        }
        if (detail.status === 'expired' && detail.expires_at) {
          return formatChatCopy(copy.chat.timelineExpired, {
            sent,
            expires: formatMoment(detail.expires_at, locale, timezone),
          });
        }
        return formatChatCopy(copy.chat.timelineSent, { sent });
      })()
    : '';

  const standaloneAnswers = detail
    ? humanizeAnswers(detail.answers, detail.selected_label, detail.selected_value, copy.chat)
    : [];

  const approvalScopeLabel = (scope: string): string => {
    if (scope === 'once') return copy.chat.scopeOnce;
    if (scope === 'run') return copy.chat.scopeRun;
    if (scope === 'always') return copy.chat.scopeAlways;
    return copy.unknownLabel;
  };
  const approvalRiskLabel = (risk: string): string => {
    if (risk === 'high') return copy.chat.riskImportant;
    if (risk === 'medium') return copy.chat.riskModerate;
    if (risk === 'low') return copy.chat.riskLight;
    return copy.unknownLabel;
  };
  const approvalProvenance = detail?.approval
    ? formatApprovalProvenance(
        {
          body_source: detail.approval.body_source ?? detail.body_source,
          tainted: detail.approval.tainted ?? detail.tainted,
          content_source: detail.approval.content_source ?? detail.content_source,
          taint_warning: detail.approval.taint_warning ?? detail.taint_warning,
        },
        copy.chat,
      )
    : {};

  const fallbackCardTitle =
    detail?.card_kind === 'email_setup'
      ? copy.chat.setupEmailDefaultTitle
      : detail?.card_kind === 'external_agent_setup'
        ? copy.chat.setupExternalAgentDefaultTitle
        : '';
  const resolvedTitle = detail?.title?.trim() || fallbackCardTitle;

  return (
    <dialog
      ref={ref}
      aria-label={resolvedTitle || copy.companionTabRequests}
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
              <Badge variant={detail.status === 'pending' ? 'warning' : 'secondary'}>
                {statusLabel(detail.status)}
              </Badge>
            ) : null}
            <h2 className="ailora-serif text-lg font-medium m-0 break-words">
              {resolvedTitle || (loading ? copy.chat.openingRecordShort : '')}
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
              <span>{copy.chat.openingRecord}</span>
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

              {detail.plugin_card ? (
                <PluginCardDetailSection
                  key={detail.card_id ?? detail.id}
                  detail={detail}
                  pc={detail.plugin_card}
                  copy={copy}
                  actionBusy={actionBusy}
                  actionError={actionError}
                  onDecide={
                    onDecidePluginCard
                      ? (decision, options) => {
                          if (actionBusy) return;
                          const cardId = detail.card_id ?? detail.id;
                          setActionBusy(true);
                          setActionError(null);
                          void onDecidePluginCard(detail.message_id, cardId, decision, options)
                            .catch((err) =>
                              setActionError(
                                err instanceof Error && err.message
                                  ? err.message
                                  : copy.chat.actionFailed,
                              ),
                            )
                            .finally(() => setActionBusy(false));
                        }
                      : undefined
                  }
                />
              ) : null}

              {detail.checkpoint ? (
                <section
                  className="request-sheet space-y-3"
                  data-testid="checkpoint-detail-section"
                >
                  <div className="request-section-label">{copy.chat.checkpointSectionLabel}</div>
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
                      copy.chat,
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
                              <Check size={16} weight="regular" aria-hidden="true" />
                            </span>
                            <span className="min-w-0 flex-1">
                              <span className="request-answer-caption">
                                {q.kind === 'text'
                                  ? copy.chat.answerYouWrote
                                  : copy.chat.answerYouChose}
                              </span>
                              <span className="request-answer-text">
                                {display.join(copy.chat.listSeparator)}
                              </span>
                            </span>
                          </div>
                        ) : (
                          <div className="request-empty-answer">{copy.chat.noAnswerLeft}</div>
                        )}
                        {isChoice && options.length > 0 ? (
                          answered ? (
                            <Disclosure className="request-fold">
                              <DisclosureTrigger className="flex w-full cursor-pointer items-center justify-between border-0 bg-transparent py-2 text-xs text-muted-foreground hover:text-foreground">
                                {({ open: expanded }) => (
                                  <>
                                    <span>{copy.chat.seeOtherOptions}</span>
                                    <ChevronDown
                                      size={15}
                                      aria-hidden="true"
                                      className={`transition-transform duration-200 ${expanded ? 'rotate-180' : ''}`}
                                    />
                                  </>
                                )}
                              </DisclosureTrigger>
                              <DisclosureContent>
                                <ul className="request-option-list pt-1">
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
                                            <Check size={12} weight="regular" aria-hidden="true" />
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
                              </DisclosureContent>
                            </Disclosure>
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
                  <div className="request-section-label">{copy.chat.whatYouLeft}</div>
                  <div className="request-answer-text">
                    {standaloneAnswers.join(copy.chat.semicolonSeparator)}
                  </div>
                </section>
              ) : detail.answers ? (
                <section className="request-sheet">
                  <div className="request-empty-answer">{copy.chat.noReadableAnswer}</div>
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
                    <span>{copy.chat.whatThisAllowed}</span>
                  </div>
                  <div className="request-route">
                    <span className="request-chip">
                      {approvalScopeLabel(detail.approval.scope)}
                    </span>
                    <span className="request-chip">
                      {approvalRiskLabel(detail.approval.risk_tier)}
                    </span>
                    <span className="request-route-text">
                      {copy.chat.viaPrefix}
                      {connectorLabel(detail.approval.connector, copy.chat)}
                      {detail.approval.destination
                        ? ` · ${copy.chat.toPrefix}${destinationLabel(
                            detail.approval.destination,
                            detail.approval.connector,
                            detail.approval.use_case,
                            copy.chat,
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
                  {approvalProvenance.contentSource ? (
                    <p className="request-body-text" data-testid="request-content-source">
                      {approvalProvenance.contentSource}
                    </p>
                  ) : null}
                  {approvalProvenance.taintWarning ? (
                    <p className="request-taint-warning" data-testid="request-taint-warning">
                      {approvalProvenance.taintWarning}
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
                        {copy.chat.seeExactAction}
                        <ChevronDown size={16} aria-hidden="true" />
                      </summary>
                      <pre className="request-code">{detail.approval.script_preview}</pre>
                    </details>
                  ) : null}
                  {detail.approval.dismissed_at ? (
                    <div className="request-empty-answer">{copy.chat.ignoredNote}</div>
                  ) : null}
                  {detail.status === 'expired' ||
                  detail.approval.status === 'expired' ||
                  Boolean(detail.approval.dismissed_at) ? (
                    <div className="space-y-2">
                      {!detail.approval.dismissed_at ? (
                        <p className="request-body-text">{copy.chat.approvalExpiredBodyDetail}</p>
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
                            {actionBusy ? copy.chat.reissuing : copy.chat.reissue}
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
                            {copy.chat.ignore}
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
                  <div className="request-section-label">{copy.chat.elicitationSectionLabel}</div>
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
                              {errors.join(copy.chat.semicolonSeparator)}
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
                                          : copy.chat.actionFailed,
                                      ),
                                    )
                                    .finally(() => setActionBusy(false));
                                }}
                              >
                                {actionBusy
                                  ? copy.chat.sendingResponding
                                  : copy.chat.approveAndContinue}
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
                                          : copy.chat.actionFailed,
                                      ),
                                    )
                                    .finally(() => setActionBusy(false));
                                }}
                              >
                                {copy.chat.decline}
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
                                  {copy.cancelAction}
                                </button>
                              ) : null}
                            </div>
                          ) : null}
                        </>
                      );
                    })()
                  ) : (
                    <div className="request-empty-answer">{copy.chat.elicitationSettled}</div>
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
                        ? copy.chat.proposalTitleSoul
                        : detail.proposal.doc_key === 'USER.md'
                          ? copy.chat.proposalTitleUser
                          : copy.chat.proposalTitleSelf}
                    </span>
                  </div>
                  {detail.proposal.reason_md ? (
                    <p className="request-body-text">{detail.proposal.reason_md}</p>
                  ) : null}
                  <div className="request-diff" aria-label={copy.chat.proposedChangesAria}>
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
                        {copy.chat.approveChange}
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
                        {copy.chat.proposalDetailKeep}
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
                    <span className="request-link-label">{copy.chat.linkedTask}</span>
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
                  {copy.chat.backToDialogue}
                </button>
              ) : null}

              {detail.status !== 'pending' ? (
                <div className="request-settled-note">
                  <AlertCircle size={16} aria-hidden="true" />
                  <span>{copy.chat.settledNote}</span>
                </div>
              ) : null}
            </>
          ) : null}
        </SoftScrollArea>
      </div>
    </dialog>
  );
}

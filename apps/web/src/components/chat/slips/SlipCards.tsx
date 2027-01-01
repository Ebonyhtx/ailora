import { useState, type CSSProperties, type MutableRefObject, type ReactNode } from 'react';
import { AnimatedChevronDown as ChevronDown, AnimatedX as X } from '../../motion/icons/index.js';
import {
  Disclosure,
  DisclosureContent,
  DisclosureTrigger,
} from '../../motion-primitives/disclosure.js';
import { SoftScrollArea } from '../../SoftScroll.js';
import { Tooltip } from '../../ui/Tooltip.js';
import { pickLocaleList, pickLocaleText, type CopyBundle } from '../../../lib/i18n.js';
import { formatChatCopy, formatElicitationPolicy, formatRiskTier } from '../../../lib/copy/chat.js';
import type {
  EphemeralSlipPayload,
  LocaleCode,
  PluginCardDecideOptions,
  PluginHookIsolationNotice,
  PluginSuggestedPermissions,
} from '../../../lib/types.js';

export interface SlipShellProps {
  readonly slipKind: string;
  readonly eyebrow: string;
  readonly title: string;
  readonly headerAction?: ReactNode;
  readonly body: ReactNode;
  readonly footer?: ReactNode;
  readonly isQuestionnaire?: boolean | undefined;
  readonly isOfferSlip?: boolean | undefined;
  readonly highlightStyle?: CSSProperties | undefined;
}

export function SlipShell({
  slipKind,
  eyebrow,
  title,
  headerAction,
  body,
  footer,
  isQuestionnaire,
  isOfferSlip,
  highlightStyle,
}: SlipShellProps) {
  return (
    <div
      className="ephemeral-slip slip-card"
      data-slip-kind={slipKind}
      data-questionnaire={isQuestionnaire ? 'true' : undefined}
      data-offer-slip={isOfferSlip ? 'true' : undefined}
      style={highlightStyle}
    >
      <div className="slip-card-header">
        <div className="slip-card-heading">
          <span className="slip-card-eyebrow">{eyebrow}</span>
          <div className="slip-card-title ailora-serif">{title}</div>
        </div>
        {headerAction ?? null}
      </div>
      <SoftScrollArea shellClassName="slip-card-body-shell" className="slip-card-body">
        {body}
      </SoftScrollArea>
      {footer ? <div className="slip-card-footer">{footer}</div> : null}
    </div>
  );
}

export interface BrowserSessionSlipCardProps {
  readonly msgId: string;
  readonly slip: EphemeralSlipPayload;
  readonly copy: CopyBundle;
  readonly minimized: boolean;
  readonly onMinimize: () => void;
  readonly onExpand: () => void;
  readonly onDismiss: () => void;
  readonly onInspectBrowserSession?: ((sessionId: string) => void) | undefined;
  readonly onBrowserSessionAction?:
    ((sessionId: string, action: 'takeover' | 'handback' | 'stop') => void) | undefined;
  readonly highlightStyle?: CSSProperties | undefined;
}

export function BrowserSessionSlipCard({
  slip,
  copy,
  minimized,
  onMinimize,
  onExpand,
  onDismiss,
  onInspectBrowserSession,
  onBrowserSessionAction,
  highlightStyle,
}: BrowserSessionSlipCardProps) {
  const sessionId = slip.session_id;
  const cardStateLabel =
    slip.card_state === 'waiting_for_you'
      ? copy.browserWaiting
      : slip.card_state === 'paused'
        ? copy.browserPaused
        : copy.browserBrowsing;

  if (minimized) {
    return (
      <div
        className="browser-minimized-chip"
        data-testid="browser-session-minimized"
        data-session-id={sessionId ?? ''}
      >
        <span className="truncate font-medium">
          {slip.title || slip.site || copy.browserDialogTitle}
        </span>
        <span style={{ color: 'var(--ailora-text-muted)' }}>· {cardStateLabel}</span>
        <span className="browser-minimized-actions">
          {sessionId && onInspectBrowserSession ? (
            <button
              type="button"
              className="browser-minimized-btn"
              onClick={() => onInspectBrowserSession(sessionId)}
            >
              {copy.browserView}
            </button>
          ) : null}
          <button type="button" className="browser-minimized-btn" onClick={onExpand}>
            {copy.browserExpand}
          </button>
        </span>
      </div>
    );
  }

  return (
    <SlipShell
      slipKind={slip.kind}
      eyebrow={copy.chat.eyebrowBrowser}
      title={slip.title || slip.site || copy.browserDialogTitle}
      highlightStyle={highlightStyle}
      headerAction={
        <Tooltip label={copy.browserDismiss}>
          <button
            type="button"
            className="icon-btn slip-card-close"
            aria-label={copy.browserDismiss}
            onClick={onMinimize}
          >
            <X size={16} aria-hidden="true" className="ailora-sig sig-close" />
          </button>
        </Tooltip>
      }
      body={
        <div className="slip-detail-list">
          <div className="slip-detail-row">
            <span className="slip-detail-label">{copy.chat.labelPage}</span>
            <span className="slip-detail-value">{slip.site || slip.url || '—'}</span>
          </div>
          <div className="slip-detail-row">
            <span className="slip-detail-label">{copy.chat.labelState}</span>
            <span className="slip-detail-value">{cardStateLabel}</span>
          </div>
          {slip.url ? (
            <div className="slip-detail-row">
              <span className="slip-detail-label">{copy.chat.labelAddress}</span>
              <span className="slip-detail-value slip-detail-url">{slip.url}</span>
            </div>
          ) : null}
        </div>
      }
      footer={
        sessionId ? (
          <>
            <button
              type="button"
              className="slip-btn slip-btn-secondary"
              onClick={() => onInspectBrowserSession?.(sessionId)}
            >
              {copy.browserView}
            </button>
            {slip.card_state === 'waiting_for_you' ? (
              <button
                type="button"
                className="slip-btn slip-btn-primary"
                onClick={() => onBrowserSessionAction?.(sessionId, 'handback')}
              >
                {copy.browserHandback}
              </button>
            ) : (
              <button
                type="button"
                className="slip-btn slip-btn-primary"
                onClick={() => onBrowserSessionAction?.(sessionId, 'takeover')}
              >
                {copy.browserTakeover}
              </button>
            )}
            <button
              type="button"
              className="slip-btn slip-btn-quiet"
              onClick={() => {
                onDismiss();
                onBrowserSessionAction?.(sessionId, 'stop');
              }}
            >
              {copy.browserStop}
            </button>
          </>
        ) : undefined
      }
    />
  );
}

export interface ProposalSlipCardProps {
  readonly slip: EphemeralSlipPayload;
  readonly copy: CopyBundle;
  readonly onDecide: (decision: 'approve' | 'reject') => void;
  readonly highlightStyle?: CSSProperties | undefined;
}

export function ProposalSlipCard({ slip, copy, onDecide, highlightStyle }: ProposalSlipCardProps) {
  const digestLines = (slip.diff_md ?? '')
    .split('\n')
    .filter((line) => line.startsWith('+') || line.startsWith('-'))
    .filter((line) => !line.startsWith('+++') && !line.startsWith('---'))
    .slice(0, 24);
  return (
    <SlipShell
      slipKind={slip.kind}
      eyebrow={copy.chat.eyebrowManuscript}
      title={slip.title || copy.chat.proposalSlipFallbackTitle}
      highlightStyle={highlightStyle}
      body={
        <div className="space-y-3">
          {slip.prompt ? <p className="slip-lead-text">{slip.prompt}</p> : null}
          {digestLines.length > 0 ? (
            <details className="slip-diff-details">
              <summary>{copy.chat.proposalSeeChange}</summary>
              <pre className="slip-diff-pre">{digestLines.join('\n')}</pre>
            </details>
          ) : null}
        </div>
      }
      footer={
        <>
          <button
            type="button"
            className="slip-btn slip-btn-primary"
            onClick={() => onDecide('approve')}
          >
            {copy.chat.proposalWriteIn}
          </button>
          <button
            type="button"
            className="slip-btn slip-btn-quiet"
            onClick={() => onDecide('reject')}
          >
            {copy.chat.proposalSlipKeep}
          </button>
        </>
      }
    />
  );
}

export interface RoutineSetupSlipCardProps {
  readonly msgId: string;
  readonly slip: EphemeralSlipPayload;
  readonly copy: CopyBundle;
  readonly locale: LocaleCode;
  readonly offerFoldRefs: MutableRefObject<Map<string, HTMLDivElement>>;
  readonly onRevealOfferFold: (msgId: string, open: boolean) => void;
  readonly onDecide: (decision: 'allow_auto' | 'ask_first' | 'cancel') => void;
  readonly highlightStyle?: CSSProperties | undefined;
}

export function RoutineSetupSlipCard({
  msgId,
  slip,
  copy,
  locale,
  offerFoldRefs,
  onRevealOfferFold,
  onDecide,
  highlightStyle,
}: RoutineSetupSlipCardProps) {
  const offers = slip.autonomy_offers ?? [];
  const externalExecutorLabel =
    slip.worker_adapter === 'acp' || slip.worker_adapter === 'a2a'
      ? `${slip.worker_adapter === 'acp' ? copy.footprint.executionBackendAcpTag : copy.footprint.executionBackendA2aTag}${slip.target_agent ? ` · ${slip.target_agent}` : ''}`
      : null;
  if (offers.length > 0) {
    return (
      <SlipShell
        slipKind={slip.kind}
        eyebrow={copy.chat.trustEyebrow}
        title={formatChatCopy(copy.chat.trustTitleTemplate, {
          task: slip.title || copy.chat.routineSlipFallbackTitle,
        })}
        isOfferSlip
        highlightStyle={highlightStyle}
        body={
          <div className="slip-trust-body" data-trust-offers="true">
            {externalExecutorLabel ? (
              <p className="slip-detail-label" data-testid="routine-setup-executor">
                {`${copy.chat.routineSlipExecutorPrefix}${externalExecutorLabel}`}
              </p>
            ) : null}
            <div className="slip-trust-section">
              <div className="slip-detail-label">{copy.chat.trustScopeHeading}</div>
              <ul className="slip-trust-list">
                {offers.map((offer) => (
                  <li key={offer.offer_id}>
                    {offer.kind === 'project'
                      ? copy.chat.trustProjectScope
                      : pickLocaleText(locale, offer.title_zh, offer.title_en)}
                  </li>
                ))}
              </ul>
              <p className="slip-lead-text">{copy.chat.trustWhatStillAsks}</p>
            </div>
            <Disclosure
              className="slip-scope-fold"
              rootRef={(node) => {
                if (node) offerFoldRefs.current.set(msgId, node);
                else offerFoldRefs.current.delete(msgId);
              }}
              onOpenChange={(open) => onRevealOfferFold(msgId, open)}
            >
              <DisclosureTrigger className="slip-scope-trigger">
                {({ open }) => (
                  <>
                    <span>{copy.chat.trustSeeDetails}</span>
                    <ChevronDown
                      size={16}
                      aria-hidden="true"
                      className={open ? 'slip-scope-chevron is-open' : 'slip-scope-chevron'}
                    />
                  </>
                )}
              </DisclosureTrigger>
              <DisclosureContent>
                <div className="slip-scope-panel">
                  {offers.map((offer) => {
                    const details = pickLocaleList(locale, offer.details_zh, offer.details_en);
                    const riskNote = pickLocaleText(
                      locale,
                      offer.risk_note_zh ?? '',
                      offer.risk_note_en ?? '',
                    );
                    return (
                      <div key={offer.offer_id} className="slip-scope-offer-detail">
                        <div className="slip-detail-label">
                          {pickLocaleText(locale, offer.title_zh, offer.title_en)}
                        </div>
                        {details.length > 0 ? (
                          <ul className="slip-scope-details">
                            {details.map((detail) => (
                              <li key={detail}>{detail}</li>
                            ))}
                          </ul>
                        ) : null}
                        {riskNote ? <p className="slip-lead-text">{riskNote}</p> : null}
                      </div>
                    );
                  })}
                  <p className="slip-detail-label">{copy.chat.trustWithdrawHint}</p>
                </div>
              </DisclosureContent>
            </Disclosure>
          </div>
        }
        footer={
          <>
            <button
              type="button"
              className="slip-btn slip-btn-primary"
              onClick={() => onDecide('allow_auto')}
            >
              {copy.chat.trustHandOver}
            </button>
            <button
              type="button"
              className="slip-btn slip-btn-secondary"
              onClick={() => onDecide('ask_first')}
            >
              {copy.chat.trustAskEveryTime}
            </button>
            <button
              type="button"
              className="slip-btn slip-btn-quiet"
              onClick={() => onDecide('cancel')}
            >
              {copy.cancelAction}
            </button>
          </>
        }
      />
    );
  }
  return (
    <SlipShell
      slipKind={slip.kind}
      eyebrow={copy.chat.eyebrowScheduledTask}
      title={slip.title || copy.chat.routineSlipFallbackTitle}
      highlightStyle={highlightStyle}
      body={
        <div className="space-y-1.5">
          {externalExecutorLabel ? (
            <p className="slip-detail-label" data-testid="routine-setup-executor">
              {`${copy.chat.routineSlipExecutorPrefix}${externalExecutorLabel}`}
            </p>
          ) : null}
          <p className="slip-lead-text">{slip.prompt || copy.chat.routineSlipFallbackPrompt}</p>
        </div>
      }
      footer={
        <>
          <button
            type="button"
            className="slip-btn slip-btn-primary"
            onClick={() => onDecide('allow_auto')}
          >
            {copy.chat.decisionAllowAuto}
          </button>
          <button
            type="button"
            className="slip-btn slip-btn-secondary"
            onClick={() => onDecide('ask_first')}
          >
            {copy.chat.decisionAskFirst}
          </button>
          <button
            type="button"
            className="slip-btn slip-btn-quiet"
            onClick={() => onDecide('cancel')}
          >
            {copy.cancelAction}
          </button>
        </>
      }
    />
  );
}

export interface PluginSlipCardProps {
  readonly slip: EphemeralSlipPayload;
  readonly copy: CopyBundle;
  readonly busy: boolean;
  readonly error?: string | undefined;
  readonly onDecide: (decision: 'confirm' | 'cancel', options?: PluginCardDecideOptions) => void;
  readonly highlightStyle?: CSSProperties | undefined;
}

export function extractPluginHookIsolationNotices(
  raw: Readonly<Record<string, unknown>>,
  components: readonly Readonly<Record<string, unknown>>[],
): PluginHookIsolationNotice[] {
  const seen = new Set<string>();
  const out: PluginHookIsolationNotice[] = [];
  if (Array.isArray(raw['hook_isolation_notices'])) {
    for (const item of raw['hook_isolation_notices']) {
      if (!item || typeof item !== 'object') continue;
      const obj = item as Record<string, unknown>;
      const hookKey = typeof obj['hook_key'] === 'string' ? obj['hook_key'] : '';
      const notice = typeof obj['isolation_notice'] === 'string' ? obj['isolation_notice'] : '';
      if (!hookKey || !notice || seen.has(hookKey)) continue;
      seen.add(hookKey);
      out.push({
        hook_key: hookKey,
        display_name: typeof obj['display_name'] === 'string' ? obj['display_name'] : hookKey,
        status:
          obj['status'] === 'declarative_allowed' || obj['status'] === 'unsupported_disabled'
            ? obj['status']
            : 'host_command_disabled',
        host_command_disabled: obj['host_command_disabled'] !== false,
        isolation_notice: notice,
      });
    }
  }
  for (const comp of components) {
    if (comp['component_type'] !== 'hook') continue;
    const hookKey = typeof comp['component_key'] === 'string' ? comp['component_key'] : '';
    const notice = typeof comp['isolation_notice'] === 'string' ? comp['isolation_notice'] : '';
    const hostDisabled =
      comp['host_command_disabled'] === true ||
      comp['hook_isolation_status'] === 'host_command_disabled';
    if (!hookKey || (!notice && !hostDisabled) || seen.has(hookKey)) continue;
    seen.add(hookKey);
    out.push({
      hook_key: hookKey,
      display_name: typeof comp['display_name'] === 'string' ? comp['display_name'] : hookKey,
      status: hostDisabled ? 'host_command_disabled' : 'unsupported_disabled',
      host_command_disabled: hostDisabled,
      isolation_notice: notice,
    });
  }
  return out;
}

export function extractPluginSuggestedPermissions(
  raw: Readonly<Record<string, unknown>>,
): PluginSuggestedPermissions | null {
  const sp = raw['suggested_permissions'];
  if (!sp || typeof sp !== 'object' || Array.isArray(sp)) return null;
  const obj = sp as Record<string, unknown>;
  const sandboxShell = obj['sandbox_shell'] === true;
  const egressDomains = Array.isArray(obj['egress_domains'])
    ? (obj['egress_domains'] as unknown[]).filter(
        (d): d is string => typeof d === 'string' && d.trim().length > 0 && d.trim() !== '*',
      )
    : [];
  const reasons = Array.isArray(obj['reasons'])
    ? (obj['reasons'] as unknown[]).filter(
        (r): r is string => typeof r === 'string' && r.length > 0,
      )
    : [];
  if (!sandboxShell && egressDomains.length === 0) return null;
  return {
    sandbox_shell: sandboxShell,
    egress_domains: egressDomains,
    reasons,
  };
}

/**
 * Formats plugin scope metadata into plain-language user capability text without exposing
 * internal `allowed_tools` names (ADR-0124 Major-7).
 */
export function describePluginScopeCapabilities(
  scopes: Readonly<Record<string, unknown>> | null | undefined,
  copy: CopyBundle['chat'],
): string {
  if (!scopes) return '';
  const scopeHasSandboxShell =
    Array.isArray(scopes['allowed_tools']) &&
    (scopes['allowed_tools'] as unknown[]).some(
      (t) => t === 'sandbox_shell' || t === 'shell' || t === 'shell_job',
    );
  const scopeEgressDomains = Array.isArray(scopes['egress_domains'])
    ? (scopes['egress_domains'] as unknown[]).filter((v): v is string => typeof v === 'string')
    : [];
  return [
    scopeHasSandboxShell ? copy.pluginScopeSandboxShell : '',
    scopeEgressDomains.length > 0 ? `${copy.sitesPrefix}${scopeEgressDomains.join(', ')}` : '',
  ]
    .filter(Boolean)
    .join(' · ');
}

export function PluginSlipCard({
  slip,
  copy,
  busy,
  error,
  onDecide,
  highlightStyle,
}: PluginSlipCardProps) {
  const raw = slip as unknown as Record<string, unknown>;
  const operation = typeof raw['operation'] === 'string' ? raw['operation'] : '';
  const pluginName = typeof raw['plugin_name'] === 'string' ? raw['plugin_name'] : '';
  const displayName =
    typeof raw['display_name'] === 'string'
      ? raw['display_name']
      : typeof raw['plugin_display_name'] === 'string'
        ? raw['plugin_display_name']
        : pluginName;
  const components = Array.isArray(raw['components'])
    ? (raw['components'] as Array<Record<string, unknown>>)
    : [];
  const scopes =
    raw['scopes'] && typeof raw['scopes'] === 'object'
      ? (raw['scopes'] as Record<string, unknown>)
      : null;
  const approvalAction = typeof raw['approval_action'] === 'string' ? raw['approval_action'] : '';
  const isComponentApproval = slip.kind === 'plugin_component_approval';
  const sourceType = typeof raw['source_type'] === 'string' ? raw['source_type'] : '';
  const sourceRef = typeof raw['source_ref'] === 'string' ? raw['source_ref'] : '';
  const sha = typeof raw['archive_sha256'] === 'string' ? raw['archive_sha256'] : '';
  const warnings = Array.isArray(raw['warnings'])
    ? (raw['warnings'] as unknown[]).filter((w): w is string => typeof w === 'string')
    : [];
  const enabled = raw['enabled'] === true;
  const componentType = typeof raw['component_type'] === 'string' ? raw['component_type'] : '';
  const componentKey = typeof raw['component_key'] === 'string' ? raw['component_key'] : '';
  const componentDisplay =
    typeof raw['component_display_name'] === 'string'
      ? raw['component_display_name']
      : componentKey;
  const componentObj =
    raw['component'] && typeof raw['component'] === 'object'
      ? (raw['component'] as Record<string, unknown>)
      : null;
  const componentDigest =
    typeof raw['digest'] === 'string'
      ? raw['digest']
      : componentObj && typeof componentObj['digest'] === 'string'
        ? componentObj['digest']
        : '';

  const hookIsolationNotices = extractPluginHookIsolationNotices(
    raw,
    componentObj ? [...components, componentObj] : components,
  );
  const suggestedPermissions =
    operation === 'install' || operation === 'install_skill'
      ? extractPluginSuggestedPermissions(raw)
      : null;
  const [grantSandboxShell, setGrantSandboxShell] = useState(
    Boolean(suggestedPermissions?.sandbox_shell),
  );
  const [grantEgress, setGrantEgress] = useState(
    Boolean(suggestedPermissions && suggestedPermissions.egress_domains.length > 0),
  );

  const renderComponentSummary = (comp: Record<string, unknown>) => {
    const mcp =
      comp['mcp'] && typeof comp['mcp'] === 'object'
        ? (comp['mcp'] as Record<string, unknown>)
        : null;
    const egress = Array.isArray(comp['egress_domains'])
      ? (comp['egress_domains'] as unknown[]).filter((v): v is string => typeof v === 'string')
      : [];
    const compType = String(comp['component_type'] ?? '');
    const hostHookDisabled =
      compType === 'hook' &&
      (comp['host_command_disabled'] === true ||
        comp['hook_isolation_status'] === 'host_command_disabled');
    const hookNotice = typeof comp['isolation_notice'] === 'string' ? comp['isolation_notice'] : '';
    const componentTypeText = (type: string): string =>
      copy.chat.pluginComponentTypeLabels[type] ?? type;
    const componentStatusText = (status: string): string =>
      copy.chat.pluginComponentStatusLabels[status] ?? status;
    return (
      <li key={`${compType}:${String(comp['component_key'] ?? '')}`} className="settings-list-row">
        <span className="settings-list-label">
          <span>
            {String(comp['display_name'] ?? comp['component_key'] ?? '')}
            {comp['component_key'] ? ` · ${String(comp['component_key'])}` : ''}
          </span>
          <span className="settings-row-desc" style={{ display: 'block' }}>
            {[
              componentTypeText(compType),
              hostHookDisabled
                ? copy.chat.pluginHookHostDisabledTag
                : componentStatusText(String(comp['status'] ?? '')),
              comp['approval_state'] && !hostHookDisabled
                ? componentStatusText(String(comp['approval_state']))
                : '',
            ]
              .filter(Boolean)
              .join(' · ')}
          </span>
          {mcp ? (
            <span className="settings-row-desc settings-row-desc-mono" style={{ display: 'block' }}>
              {[
                typeof mcp['transport'] === 'string' ? mcp['transport'] : '',
                typeof mcp['url'] === 'string' ? mcp['url'] : '',
                typeof mcp['command'] === 'string' ? mcp['command'] : '',
                typeof mcp['elicitation_policy'] === 'string'
                  ? formatElicitationPolicy(mcp['elicitation_policy'], copy.chat)
                  : '',
                typeof mcp['default_risk_tier'] === 'string'
                  ? `${copy.chat.riskLabelPrefix}${formatRiskTier(
                      mcp['default_risk_tier'],
                      copy.chat,
                    )}`
                  : '',
              ]
                .filter(Boolean)
                .join(' · ')}
            </span>
          ) : null}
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

  const confirmLabel = isComponentApproval
    ? approvalAction === 'approve'
      ? copy.chat.approveComponent
      : copy.chat.revokeApproval
    : operation === 'install'
      ? copy.chat.pluginInstall
      : operation === 'remove'
        ? copy.chat.pluginRemove
        : operation === 'set_enabled' || operation === 'component_set_enabled'
          ? enabled
            ? copy.chat.pluginEnable
            : copy.chat.pluginDisable
          : copy.chat.pluginConfirm;

  const scopeSummary = describePluginScopeCapabilities(scopes, copy.chat);

  const handleConfirmClick = () => {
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
    <SlipShell
      slipKind={slip.kind}
      eyebrow={copy.chat.eyebrowPlugins}
      title={slip.title || copy.chat.pluginActionFallbackTitle}
      highlightStyle={highlightStyle}
      body={
        <div className="space-y-3">
          {slip.prompt ? <p className="slip-lead-text">{slip.prompt}</p> : null}
          <div className="slip-detail-list">
            <div className="slip-detail-row">
              <span className="slip-detail-label">{copy.chat.labelPlugin}</span>
              <span className="slip-detail-value">{displayName || pluginName || '—'}</span>
            </div>
            {sourceType ? (
              <div className="slip-detail-row">
                <span className="slip-detail-label">{copy.chat.labelSource}</span>
                <span className="slip-detail-value">
                  {sourceType}
                  {sourceRef ? ` · ${sourceRef}` : ''}
                </span>
              </div>
            ) : null}
            {sha ? (
              <div className="slip-detail-row">
                <span className="slip-detail-label">sha256</span>
                <span className="slip-detail-value settings-row-desc-mono" title={sha}>
                  {sha.slice(0, 16)}…
                </span>
              </div>
            ) : null}
            {isComponentApproval ? (
              <>
                <div className="slip-detail-row">
                  <span className="slip-detail-label">{copy.chat.labelComponent}</span>
                  <span className="slip-detail-value">
                    {componentDisplay} ·{' '}
                    {copy.chat.pluginComponentTypeLabels[componentType] ?? componentType}/
                    {componentKey}
                  </span>
                </div>
                {scopeSummary ? (
                  <div className="slip-detail-row">
                    <span className="slip-detail-label">{copy.chat.labelScope}</span>
                    <span className="slip-detail-value">{scopeSummary}</span>
                  </div>
                ) : null}
                {componentDigest ? (
                  <div className="slip-detail-row">
                    <span className="slip-detail-label">sha256</span>
                    <span
                      className="slip-detail-value settings-row-desc-mono"
                      title={componentDigest}
                    >
                      {componentDigest.slice(0, 16)}…
                    </span>
                  </div>
                ) : null}
              </>
            ) : null}
          </div>
          {hookIsolationNotices.length > 0 ? (
            <div
              className="slip-trust-section"
              role="note"
              data-testid="plugin-card-hook-isolation"
            >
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
                    disabled={busy}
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
                    disabled={busy}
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
          {components.length > 0 && !isComponentApproval ? (
            <ul className="settings-list">{components.map(renderComponentSummary)}</ul>
          ) : null}
          {raw['component'] && typeof raw['component'] === 'object' ? (
            <ul className="settings-list">
              {renderComponentSummary(raw['component'] as Record<string, unknown>)}
            </ul>
          ) : null}
          {warnings.length > 0 ? (
            <p className="settings-row-desc">
              {copy.chat.warningsPrefix}
              {warnings.join(' · ')}
            </p>
          ) : null}
          {error ? (
            <div className="cp-decision-error" role="alert">
              {error}
            </div>
          ) : null}
        </div>
      }
      footer={
        <>
          <button
            type="button"
            className="slip-btn slip-btn-primary"
            disabled={busy}
            onClick={handleConfirmClick}
          >
            {busy ? copy.chat.pluginWorking : confirmLabel}
          </button>
          <button
            type="button"
            className="slip-btn slip-btn-quiet"
            disabled={busy}
            onClick={() => onDecide('cancel')}
          >
            {copy.cancelAction}
          </button>
        </>
      }
    />
  );
}

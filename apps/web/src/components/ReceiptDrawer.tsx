import { useEffect, useState } from 'react';
import {
  ArrowSquareOut as ExternalLink,
  CircleNotch as Loader2,
  Quotes,
  WarningCircle as AlertCircle,
  X,
} from '@phosphor-icons/react';
import { ailoraApi } from '../lib/api.js';
import { formatDeskDate, type CopyBundle } from '../lib/i18n.js';
import type { LocaleCode, MessageReceipt } from '../lib/types.js';
import { SoftScrollArea } from './SoftScroll.js';
import { useAiloraDialog } from './ui/useAiloraDialog.js';

export interface ReceiptDrawerProps {
  readonly open: boolean;
  readonly messageId: string | null;
  readonly copy: CopyBundle;
  readonly locale: LocaleCode;
  readonly timezone: string;
  readonly onClose: () => void;
}

function claimStatusLabel(status: string, copy: CopyBundle): string {
  if (status === 'active' || status === 'superseded' || status === 'forgotten') {
    return copy.receiptClaimStatus[status];
  }
  return copy.receiptClaimStatus.other;
}

function claimTopicLabel(topic: string, copy: CopyBundle): string {
  const key = topic.trim().toLowerCase();
  if (
    key === 'preference' ||
    key === 'fact' ||
    key === 'person' ||
    key === 'group' ||
    key === 'rule' ||
    key === 'project'
  ) {
    return copy.receiptTopics[key];
  }
  return copy.receiptTopics.other;
}

function runStatusLabel(status: string | null, copy: CopyBundle): string {
  if (!status) return copy.receiptNone;
  const key = status.trim().toLowerCase();
  if (
    key === 'queued' ||
    key === 'running' ||
    key === 'completed' ||
    key === 'failed' ||
    key === 'cancelled' ||
    key === 'interrupted' ||
    key === 'paused'
  ) {
    return copy.receiptRunStatuses[key];
  }
  return copy.receiptRunStatuses.other;
}

function compactSourceLabel(raw: string): string {
  const trimmed = raw.trim();
  if (!trimmed) return '';
  try {
    const parsed = new URL(trimmed);
    if (parsed.username || parsed.password) return parsed.hostname || '…';
    const host = parsed.hostname.replace(/^www\./i, '');
    const path = parsed.pathname === '/' ? '' : parsed.pathname;
    return `${host}${path}`.slice(0, 56);
  } catch {
    return trimmed.slice(0, 56);
  }
}

function safeExternalSourceHref(raw: string): string | null {
  const trimmed = raw.trim();
  if (!trimmed) return null;
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return null;
    if (parsed.username || parsed.password) return null;
    return parsed.toString();
  } catch {
    return null;
  }
}

function attachmentTitle(entry: Record<string, unknown>, fallbackIndex: number): string {
  const title = entry['title'];
  if (typeof title === 'string' && title.trim()) return title.trim();
  const id = entry['library_item_id'];
  if (typeof id === 'string' && id.trim()) return id.trim();
  return `#${fallbackIndex + 1}`;
}

export function ReceiptDrawer({
  open,
  messageId,
  copy,
  locale,
  timezone,
  onClose,
}: ReceiptDrawerProps) {
  const { ref, onCancel, onClickBackdrop, dialogProps } = useAiloraDialog(open, onClose);
  const [receipt, setReceipt] = useState<MessageReceipt | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    if (!open || !messageId || messageId.startsWith('local_')) {
      setReceipt(null);
      setLoading(false);
      setError(null);
      return;
    }
    let cancelled = false;
    setReceipt(null);
    setError(null);
    setLoading(true);
    void ailoraApi
      .getMessageReceipt(messageId)
      .then((result) => {
        if (cancelled) return;
        setReceipt(result);
      })
      .catch(() => {
        if (cancelled) return;
        setError(copy.receiptLoadError);
      })
      .finally(() => {
        if (!cancelled) setLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, [copy.receiptLoadError, messageId, open]);

  const hasRun = Boolean(receipt?.provenance.run_id);

  return (
    <dialog
      ref={ref}
      className="ailora-dialog ailora-dialog-receipt"
      aria-label={copy.receiptAria}
      onCancel={onCancel}
      onClick={onClickBackdrop}
      {...dialogProps}
    >
      <div className="flex h-full min-h-0 flex-col">
        <div className="receipt-drawer-head">
          <div className="flex min-w-0 items-center gap-2.5">
            <span className="receipt-drawer-mark" aria-hidden="true">
              <Quotes size={16} />
            </span>
            <div className="min-w-0">
              <h3 className="ailora-serif m-0 truncate text-base font-semibold">
                {copy.receiptTitle}
              </h3>
              {receipt ? (
                <div className="mt-0.5 text-xs" style={{ color: 'var(--ailora-text-muted)' }}>
                  {formatDeskDate(receipt.created_at, locale, timezone)}
                </div>
              ) : null}
            </div>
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

        <SoftScrollArea className="receipt-drawer-body">
          <div className="receipt-drawer-scroll">
            {loading ? (
              <div
                role="status"
                aria-busy="true"
                className="flex flex-col items-center gap-2 py-12 text-xs"
                style={{ color: 'var(--ailora-text-muted)' }}
              >
                <Loader2
                  size={16}
                  className="animate-spin motion-reduce:animate-none"
                  aria-hidden="true"
                />
                <span>{copy.receiptLoading}</span>
              </div>
            ) : error ? (
              <div
                role="alert"
                className="flex flex-col items-center gap-2 py-12 text-center text-xs"
                style={{ color: 'var(--ailora-text-muted)' }}
              >
                <AlertCircle
                  size={18}
                  style={{ color: 'var(--ailora-accent-amber)' }}
                  aria-hidden="true"
                />
                <span>{error}</span>
              </div>
            ) : receipt ? (
              <div className="space-y-4">
                {receipt.text.trim() ? (
                  <blockquote className="receipt-reply-quote ailora-serif">
                    {receipt.text.trim().slice(0, 280)}
                    {receipt.text.trim().length > 280 ? '…' : ''}
                  </blockquote>
                ) : null}

                <section className="space-y-2">
                  <h4 className="receipt-section-heading">{copy.receiptClaimsHeading}</h4>
                  {receipt.cited_claims.length === 0 ? (
                    <p className="receipt-empty-note m-0">{copy.receiptClaimsEmpty}</p>
                  ) : (
                    <ul className="m-0 list-none space-y-2 p-0">
                      {receipt.cited_claims.map((claim) => (
                        <li key={claim.claim_id} className="receipt-claim-card">
                          <div className="flex flex-wrap items-center justify-between gap-1.5 text-xs">
                            <span
                              className="rounded-full px-2 py-0.5"
                              style={{
                                background: 'var(--ailora-surface-subtle)',
                                color: 'var(--ailora-text-secondary)',
                              }}
                            >
                              {claimTopicLabel(claim.topic, copy)}
                            </span>
                            <span style={{ color: 'var(--ailora-text-muted)' }}>
                              {claimStatusLabel(claim.status, copy)} · v{claim.version}
                            </span>
                          </div>
                          <div
                            className="ailora-serif text-sm leading-relaxed"
                            style={{ color: 'var(--ailora-text-primary)' }}
                          >
                            {claim.text}
                          </div>
                          <div className="receipt-claim-source">
                            <div className="text-xs font-medium">{copy.receiptOriginalQuote}</div>
                            <div className="text-xs leading-relaxed">{claim.source_quote}</div>
                          </div>
                          <div className="flex flex-wrap gap-x-3 gap-y-1 text-xs">
                            {claim.source_message_id ? (
                              <span style={{ color: 'var(--ailora-text-muted)' }}>
                                {copy.receiptSourceConversation}
                              </span>
                            ) : null}
                            {claim.source_uri
                              ? (() => {
                                  const safeHref = safeExternalSourceHref(claim.source_uri);
                                  if (!safeHref) {
                                    return (
                                      <span
                                        className="max-w-[220px] truncate"
                                        style={{ color: 'var(--ailora-text-muted)' }}
                                      >
                                        {claim.source_uri}
                                      </span>
                                    );
                                  }
                                  return (
                                    <a
                                      href={safeHref}
                                      target="_blank"
                                      rel="noopener noreferrer"
                                      title={claim.source_uri}
                                      className="inline-flex items-center gap-1"
                                      style={{ color: 'var(--ailora-accent-seal)' }}
                                    >
                                      <span className="max-w-[220px] truncate">
                                        {copy.receiptSourceLink}:{' '}
                                        {compactSourceLabel(claim.source_uri)}
                                      </span>
                                      <ExternalLink size={16} aria-hidden="true" />
                                    </a>
                                  );
                                })()
                              : null}
                          </div>
                          {claim.source_message_id ? (
                            <details className="receipt-details">
                              <summary>{copy.receiptDetailsSummary}</summary>
                              <dl className="m-0 grid grid-cols-[auto_minmax(0,1fr)] gap-x-3 gap-y-1 text-xs">
                                <dt style={{ color: 'var(--ailora-text-muted)' }}>
                                  {copy.receiptSourceMessage}
                                </dt>
                                <dd
                                  className="ailora-mono m-0 break-all"
                                  style={{ color: 'var(--ailora-text-secondary)' }}
                                >
                                  {claim.source_message_id}
                                </dd>
                              </dl>
                            </details>
                          ) : null}
                        </li>
                      ))}
                    </ul>
                  )}
                </section>

                <section className="receipt-provenance-card">
                  <h4 className="receipt-section-heading m-0">{copy.receiptProvenanceHeading}</h4>
                  {!hasRun ? (
                    <p className="receipt-empty-note m-0">{copy.receiptNoRun}</p>
                  ) : (
                    <>
                      <dl className="m-0 grid grid-cols-[auto_minmax(0,1fr)] gap-x-3 gap-y-1.5 text-xs">
                        <dt style={{ color: 'var(--ailora-text-muted)' }}>
                          {copy.receiptRunStatus}
                        </dt>
                        <dd className="m-0" style={{ color: 'var(--ailora-text-secondary)' }}>
                          {runStatusLabel(receipt.provenance.run_status, copy)}
                        </dd>
                        <dt style={{ color: 'var(--ailora-text-muted)' }}>
                          {copy.receiptStepsLabel}
                        </dt>
                        <dd className="m-0" style={{ color: 'var(--ailora-text-secondary)' }}>
                          {receipt.provenance.steps_total}
                        </dd>
                        <dt style={{ color: 'var(--ailora-text-muted)' }}>
                          {copy.receiptSourcesLabel}
                        </dt>
                        <dd
                          className="m-0 break-words"
                          style={{ color: 'var(--ailora-text-secondary)' }}
                        >
                          {receipt.provenance.sources.length === 0
                            ? copy.receiptNone
                            : receipt.provenance.sources.map(compactSourceLabel).join(' · ')}
                        </dd>
                        <dt style={{ color: 'var(--ailora-text-muted)' }}>
                          {copy.receiptAttachmentsLabel}
                        </dt>
                        <dd
                          className="m-0 break-words"
                          style={{ color: 'var(--ailora-text-secondary)' }}
                        >
                          {receipt.provenance.attachments.length === 0
                            ? copy.receiptNone
                            : receipt.provenance.attachments
                                .map((entry, index) => attachmentTitle(entry, index))
                                .join(' · ')}
                        </dd>
                      </dl>
                      <details className="receipt-details">
                        <summary>{copy.receiptDetailsSummary}</summary>
                        <dl className="m-0 grid grid-cols-[auto_minmax(0,1fr)] gap-x-3 gap-y-1.5 text-xs">
                          <dt style={{ color: 'var(--ailora-text-muted)' }}>
                            {copy.receiptRunLabel}
                          </dt>
                          <dd
                            className="ailora-mono m-0 break-all"
                            style={{ color: 'var(--ailora-text-primary)' }}
                          >
                            {receipt.provenance.run_id}
                          </dd>
                          <dt style={{ color: 'var(--ailora-text-muted)' }}>
                            {copy.receiptRawStatusLabel}
                          </dt>
                          <dd
                            className="ailora-mono m-0"
                            style={{ color: 'var(--ailora-text-secondary)' }}
                          >
                            {receipt.provenance.run_status ?? copy.receiptNone}
                          </dd>
                          <dt style={{ color: 'var(--ailora-text-muted)' }}>
                            {copy.receiptApprovalsLabel}
                          </dt>
                          <dd
                            className="ailora-mono m-0 break-all"
                            style={{ color: 'var(--ailora-text-secondary)' }}
                          >
                            {receipt.provenance.approval_ids.length === 0
                              ? copy.receiptNone
                              : receipt.provenance.approval_ids.join(' · ')}
                          </dd>
                        </dl>
                      </details>
                    </>
                  )}
                </section>

                <p
                  className="receipt-privacy-note m-0"
                  style={{ fontSize: 'var(--ailora-text-xs, 12.5px)' }}
                >
                  {copy.receiptPrivacyNote}
                </p>
              </div>
            ) : null}
          </div>
        </SoftScrollArea>
      </div>
    </dialog>
  );
}

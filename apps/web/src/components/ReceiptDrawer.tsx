import { useEffect, useState } from 'react';
import { LoaderCircle as Loader2 } from 'lucide-react';
import { AnimatedBadgeAlert as AlertCircle, AnimatedX as X } from './motion/icons/index.js';
import { ailoraApi } from '../lib/api.js';
import { formatDeskDate, type CopyBundle } from '../lib/i18n.js';
import type { LocaleCode, MessageReceipt } from '../lib/types.js';
import { SourceStack, type SourceCitationItem } from './reactbits/SourceStack.js';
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

  const stackItems: SourceCitationItem[] = [];
  if (receipt) {
    for (const claim of receipt.cited_claims) {
      const safeHref = claim.source_uri ? safeExternalSourceHref(claim.source_uri) : null;
      stackItems.push({
        id: claim.claim_id,
        publisher: `${claimTopicLabel(claim.topic, copy)} · ${claimStatusLabel(claim.status, copy)} v${claim.version}`,
        title: claim.text,
        ...(claim.source_quote ? { excerpt: claim.source_quote } : {}),
        ...(safeHref ? { href: safeHref } : {}),
      });
    }
    if (receipt.provenance.run_id) {
      const sourceText =
        receipt.provenance.sources.length === 0
          ? copy.receiptNone
          : receipt.provenance.sources.map(compactSourceLabel).join(' · ');
      const attachText =
        receipt.provenance.attachments.length === 0
          ? copy.receiptNone
          : receipt.provenance.attachments
              .map((entry, idx) => attachmentTitle(entry, idx))
              .join(' · ');
      stackItems.push({
        id: `run:${receipt.provenance.run_id}`,
        publisher: copy.receiptProvenanceHeading,
        title: `${runStatusLabel(receipt.provenance.run_status, copy)} · ${copy.receiptStepsLabel} ${receipt.provenance.steps_total}`,
        excerpt: `${copy.receiptSourcesLabel}: ${sourceText} · ${copy.receiptAttachmentsLabel}: ${attachText}`,
      });
    }
  }

  return (
    <dialog
      ref={ref}
      className="ailora-dialog ailora-dialog-receipt"
      aria-label={copy.receiptAria}
      onCancel={onCancel}
      onClick={onClickBackdrop}
      {...dialogProps}
    >
      <div className="p-3.5 space-y-3 bg-[var(--ailora-surface-paper)]">
        <div className="flex items-center justify-between gap-2">
          <div className="min-w-0">
            <div className="ailora-serif text-[14.5px] font-semibold truncate text-[color:var(--ailora-text-primary)]">
              {copy.receiptTitle}
            </div>
            {receipt ? (
              <div className="text-xs text-[color:var(--ailora-text-muted)] tabular-nums">
                {formatDeskDate(receipt.created_at, locale, timezone)}
              </div>
            ) : null}
          </div>
          <button
            type="button"
            onClick={onClose}
            aria-label={copy.closeLabel}
            className="icon-btn shrink-0"
          >
            <X size={16} aria-hidden="true" />
          </button>
        </div>

        {loading ? (
          <div
            role="status"
            aria-busy="true"
            className="flex items-center justify-center gap-2 py-8 text-xs text-[color:var(--ailora-text-muted)]"
          >
            <Loader2
              size={15}
              className="animate-spin motion-reduce:animate-none"
              aria-hidden="true"
            />
            <span>{copy.receiptLoading}</span>
          </div>
        ) : error ? (
          <div
            role="alert"
            className="flex items-center justify-center gap-2 py-8 text-xs text-[color:var(--ailora-text-muted)]"
          >
            <AlertCircle
              size={16}
              style={{ color: 'var(--ailora-accent-amber)' }}
              aria-hidden="true"
            />
            <span>{error}</span>
          </div>
        ) : receipt ? (
          <div className="space-y-2.5">
            {stackItems.length > 0 ? (
              <SourceStack
                defaultOpen={true}
                label={copy.receiptTitle}
                prevLabel={copy.common.prevSourceLabel}
                nextLabel={copy.common.nextSourceLabel}
                sources={stackItems}
                className="max-w-full"
              />
            ) : (
              <p className="m-0 py-4 text-center text-xs text-[color:var(--ailora-text-muted)]">
                {copy.receiptClaimsEmpty}
              </p>
            )}
            <details className="receipt-details">
              <summary>{copy.receiptDetailsSummary}</summary>
              <dl className="m-0 grid grid-cols-[auto_minmax(0,1fr)] gap-x-3 gap-y-1.5 text-xs">
                {receipt.cited_claims
                  .filter((claim) => Boolean(claim.source_message_id))
                  .map((claim) => (
                    <div key={claim.claim_id} className="contents">
                      <dt style={{ color: 'var(--ailora-text-muted)' }}>
                        {copy.receiptSourceMessage}
                      </dt>
                      <dd
                        className="ailora-mono m-0 break-all"
                        style={{ color: 'var(--ailora-text-secondary)' }}
                      >
                        {claim.source_message_id}
                      </dd>
                    </div>
                  ))}
                {receipt.provenance.run_id ? (
                  <>
                    <dt style={{ color: 'var(--ailora-text-muted)' }}>{copy.receiptRunLabel}</dt>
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
                  </>
                ) : null}
              </dl>
            </details>
            <p className="receipt-privacy-note m-0 text-xs">{copy.receiptPrivacyNote}</p>
          </div>
        ) : (
          <p className="m-0 py-6 text-center text-xs text-[color:var(--ailora-text-muted)]">
            {copy.receiptClaimsEmpty}
          </p>
        )}
      </div>
    </dialog>
  );
}

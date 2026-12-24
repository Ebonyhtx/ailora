import { useState } from 'react';
import { FileText as FilePdf, Film } from 'lucide-react';
import {
  AnimatedFileText as FileText,
  AnimatedLink as LinkSimple,
  AnimatedVolume as SpeakerHigh,
  AnimatedBadgeAlert as AlertCircle,
  AnimatedChevronDown as ChevronDown,
} from './motion/icons/index.js';
import {
  Disclosure,
  DisclosureContent,
  DisclosureTrigger,
} from './motion-primitives/disclosure.js';
import type {
  CheckpointEvidenceRef,
  CheckpointPaymentApproval,
  CheckpointSpend,
  EphemeralSlipPayload,
  HumanCheckpointRecord,
  LocaleCode,
} from '../lib/types.js';
import { formatLongPendingHint, formatWaitElapsed } from '../lib/request-queue.js';
import { getCopy } from '../lib/i18n.js';
import { formatChatCopy } from '../lib/copy/chat.js';
import { SoftScrollArea } from './SoftScroll.js';

export type CheckpointDecision = 'approved' | 'changes_requested' | 'rejected';

export interface CheckpointEvidenceGridProps {
  readonly evidence: readonly CheckpointEvidenceRef[];
  readonly locale: LocaleCode;
  readonly onOpenAttachment?: ((libraryItemId: string) => void) | undefined;
}

function formatBytes(bytes: number | undefined): string {
  if (bytes === undefined || !Number.isFinite(bytes)) return '';
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

function formatDurationMs(ms: number | undefined): string {
  if (ms === undefined || !Number.isFinite(ms)) return '';
  const total = Math.round(ms / 1000);
  const minutes = Math.floor(total / 60);
  const seconds = total % 60;
  return `${minutes}:${String(seconds).padStart(2, '0')}`;
}

function safeLinkHref(raw: string | undefined): string | null {
  if (!raw) return null;
  try {
    const parsed = new URL(raw);
    if (parsed.protocol === 'http:' || parsed.protocol === 'https:') return parsed.toString();
  } catch {
    return null;
  }
  return null;
}

function CheckpointPromptBlock({
  prompt,
  locale,
}: {
  readonly prompt: string;
  readonly locale: LocaleCode;
}) {
  const copy = getCopy(locale);
  const lines = prompt.split('\n');
  const collapsible = lines.length > 4 || prompt.length > 320;
  if (!collapsible) {
    return <p className="slip-lead-text whitespace-pre-wrap">{prompt}</p>;
  }
  const summary =
    lines.length > 4 ? `${lines.slice(0, 2).join('\n')}\n…` : `${prompt.slice(0, 240).trimEnd()}…`;
  return (
    <div className="cp-standards-block">
      <p className="slip-lead-text whitespace-pre-wrap">{summary}</p>
      <Disclosure className="slip-scope-fold">
        <DisclosureTrigger className="slip-scope-trigger">
          {({ open }) => (
            <>
              <span>
                {open ? copy.chat.checkpointStandardsCollapse : copy.chat.checkpointStandardsExpand}
              </span>
              <ChevronDown
                size={16}
                aria-hidden="true"
                style={{ transform: open ? 'rotate(180deg)' : undefined }}
              />
            </>
          )}
        </DisclosureTrigger>
        <DisclosureContent>
          <p className="slip-lead-text whitespace-pre-wrap cp-standards-full">{prompt}</p>
        </DisclosureContent>
      </Disclosure>
    </div>
  );
}

function InvalidEvidence({ locale }: { readonly locale: LocaleCode }) {
  const copy = getCopy(locale);
  return (
    <span className="cp-evidence-invalid" role="note">
      <AlertCircle size={16} aria-hidden="true" />
      <span>{copy.chat.evidenceUnavailable}</span>
    </span>
  );
}

export function CheckpointEvidenceGrid({
  evidence,
  locale,
  onOpenAttachment,
}: CheckpointEvidenceGridProps) {
  const copy = getCopy(locale);
  const [failedIds, setFailedIds] = useState<ReadonlySet<string>>(() => new Set());
  if (evidence.length === 0) return null;
  const markFailed = (key: string) =>
    setFailedIds((prev) => (prev.has(key) ? prev : new Set([...prev, key])));
  const openItem = (libraryId: string) => {
    if (onOpenAttachment) onOpenAttachment(libraryId);
    else window.open(`/api/library/${encodeURIComponent(libraryId)}/raw`, '_blank', 'noopener');
  };

  return (
    <div className="cp-evidence-grid" data-testid="checkpoint-evidence-grid">
      {evidence.map((item, idx) => {
        const key = `${item.library_item_id ?? item.path_ref ?? item.title}-${idx}`;
        const rawSrc = item.library_item_id
          ? `/api/library/${encodeURIComponent(item.library_item_id)}/raw`
          : null;
        const meta = [
          item.mime_type,
          formatBytes(item.bytes),
          item.duration_ms !== undefined ? formatDurationMs(item.duration_ms) : null,
        ]
          .filter(Boolean)
          .join(' · ');
        if (item.kind === 'text') {
          return (
            <div key={key} className="cp-evidence-card cp-evidence-text" data-evidence-kind="text">
              <div className="cp-evidence-title">
                <FileText size={16} aria-hidden="true" />
                <span>{item.title}</span>
              </div>
              <p className="cp-evidence-text-body">{item.text}</p>
              {item.note ? <div className="cp-evidence-note">{item.note}</div> : null}
            </div>
          );
        }
        if (item.kind === 'link') {
          const href = safeLinkHref(item.path_ref);
          return (
            <div key={key} className="cp-evidence-card" data-evidence-kind="link">
              <div className="cp-evidence-title">
                <LinkSimple size={16} aria-hidden="true" />
                <span>{item.title}</span>
              </div>
              {href ? (
                <a
                  href={href}
                  target="_blank"
                  rel="noopener noreferrer"
                  className="cp-evidence-link"
                >
                  {item.path_ref}
                </a>
              ) : (
                <InvalidEvidence locale={locale} />
              )}
              {item.note ? <div className="cp-evidence-note">{item.note}</div> : null}
            </div>
          );
        }
        if (!rawSrc || failedIds.has(key)) {
          return (
            <div key={key} className="cp-evidence-card" data-evidence-kind={item.kind}>
              <div className="cp-evidence-title">
                <span>{item.title}</span>
              </div>
              {item.note ? <div className="cp-evidence-note">{item.note}</div> : null}
              <InvalidEvidence locale={locale} />
            </div>
          );
        }
        if (item.kind === 'image') {
          return (
            <div
              key={key}
              className="cp-evidence-card cp-evidence-media"
              data-evidence-kind="image"
            >
              <button
                type="button"
                className="cp-evidence-image-btn"
                onClick={() => item.library_item_id && openItem(item.library_item_id)}
                aria-label={`${copy.chat.openImageAriaPrefix}${item.title}`}
              >
                <img
                  src={rawSrc}
                  alt={item.title}
                  loading="lazy"
                  decoding="async"
                  onError={() => markFailed(key)}
                />
              </button>
              <div className="cp-evidence-caption">
                <span className="truncate">{item.title}</span>
                {meta ? <span>{meta}</span> : null}
              </div>
              {item.note ? <div className="cp-evidence-note">{item.note}</div> : null}
            </div>
          );
        }
        if (item.kind === 'video') {
          return (
            <div
              key={key}
              className="cp-evidence-card cp-evidence-media"
              data-evidence-kind="video"
            >
              {/* preload metadata + no autoplay: evidence is previewed on demand only. */}
              <video
                controls
                preload="metadata"
                src={rawSrc}
                onError={() => markFailed(key)}
                className="cp-evidence-video"
              />
              <div className="cp-evidence-caption">
                <span className="truncate">{item.title}</span>
                <span>{meta}</span>
              </div>
              {item.note ? <div className="cp-evidence-note">{item.note}</div> : null}
            </div>
          );
        }
        if (item.kind === 'audio') {
          return (
            <div key={key} className="cp-evidence-card" data-evidence-kind="audio">
              <div className="cp-evidence-title">
                <SpeakerHigh size={16} aria-hidden="true" />
                <span>{item.title}</span>
              </div>
              <audio
                controls
                preload="none"
                src={rawSrc}
                onError={() => markFailed(key)}
                className="cp-evidence-audio"
              />
              {item.note ? <div className="cp-evidence-note">{item.note}</div> : null}
            </div>
          );
        }
        const IconComp =
          item.kind === 'pdf'
            ? FilePdf
            : item.kind === 'document'
              ? FileText
              : item.kind === 'file'
                ? FileText
                : Film;
        return (
          <button
            key={key}
            type="button"
            className="cp-evidence-card cp-evidence-file"
            data-evidence-kind={item.kind}
            onClick={() => item.library_item_id && openItem(item.library_item_id)}
          >
            <span className="cp-evidence-title">
              <IconComp size={16} aria-hidden="true" />
              <span className="truncate">{item.title}</span>
            </span>
            <span className="cp-evidence-file-meta">{meta}</span>
            {item.note ? <span className="cp-evidence-note">{item.note}</span> : null}
          </button>
        );
      })}
    </div>
  );
}

export function SpendSummaryBlock({
  spend,
  locale,
  merged,
  payment,
}: {
  readonly spend: CheckpointSpend | undefined;
  readonly locale: LocaleCode;
  readonly merged: boolean;
  readonly payment: CheckpointPaymentApproval | null | undefined;
}) {
  const copy = getCopy(locale);
  const hasSpend =
    spend && (spend.amount !== undefined || spend.currency || spend.target || spend.balance_text);
  if (!hasSpend && !merged) return null;
  const amountLabel =
    spend?.amount !== undefined
      ? `${spend.currency ?? ''} ${spend.amount}`.trim()
      : copy.chat.spendAmountUnstated;
  return (
    <div className="cp-spend-block">
      <div className="slip-detail-list">
        {spend?.target ? (
          <div className="slip-detail-row">
            <span className="slip-detail-label">{copy.chat.labelTarget}</span>
            <span className="slip-detail-value">{spend.target}</span>
          </div>
        ) : null}
        {hasSpend ? (
          <div className="slip-detail-row">
            <span className="slip-detail-label">{copy.chat.labelThisTime}</span>
            <span className="slip-detail-value">
              {amountLabel}
              {merged && !spend?.balance_text ? (
                <span className="cp-spend-source">{copy.chat.spendPageSourceSuffix}</span>
              ) : null}
            </span>
          </div>
        ) : null}
        {spend?.balance_text ? (
          <div className="slip-detail-row">
            <span className="slip-detail-label">{copy.chat.labelFromPage}</span>
            <span className="slip-detail-value">
              {spend.balance_text}
              <span className="cp-spend-source">{copy.chat.spendPageSourceSuffix}</span>
            </span>
          </div>
        ) : null}
      </div>
      {merged ? (
        <div className="cp-merged-payment" data-testid="checkpoint-merged-payment">
          <div className="cp-merged-title">{copy.chat.mergedPaymentTitle}</div>
          <div className="slip-detail-list">
            <div className="slip-detail-row">
              <span className="slip-detail-label">{copy.chat.labelDestination}</span>
              <span className="slip-detail-value">
                {payment?.destination || spend?.target || '—'}
              </span>
            </div>
            <div className="slip-detail-row">
              <span className="slip-detail-label">{copy.chat.labelRisk}</span>
              <span className="slip-detail-value">{copy.chat.mergedPaymentRiskValue}</span>
            </div>
          </div>
        </div>
      ) : null}
    </div>
  );
}

export function CheckpointDecisionButtons({
  allowComment,
  merged,
  paymentReconfirm,
  locale,
  busy,
  error,
  onDecide,
}: {
  readonly allowComment: boolean;
  readonly merged: boolean;
  readonly paymentReconfirm: boolean;
  readonly locale: LocaleCode;
  readonly busy: boolean;
  readonly error: string | null;
  readonly onDecide: (decision: CheckpointDecision, comment?: string) => void;
}) {
  const copy = getCopy(locale);
  const [commentOpen, setCommentOpen] = useState(false);
  const [comment, setComment] = useState('');
  const [stopConfirm, setStopConfirm] = useState(false);
  return (
    <div className="space-y-2.5">
      {commentOpen ? (
        <div className="space-y-2">
          <textarea
            aria-label={copy.chat.changeRequestLabel}
            className="slip-text-input w-full min-h-[76px]"
            maxLength={4000}
            value={comment}
            onChange={(e) => setComment(e.target.value)}
            placeholder={copy.chat.changeRequestPlaceholder}
          />
          <div className="flex items-center justify-between gap-2 text-xs">
            <span style={{ color: 'var(--ailora-text-muted)' }}>{comment.length}/4000</span>
            <span className="flex items-center gap-2">
              <button
                type="button"
                className="slip-btn slip-btn-quiet"
                disabled={busy}
                onClick={() => setCommentOpen(false)}
              >
                {copy.chat.hideComment}
              </button>
              <button
                type="button"
                className="slip-btn slip-btn-secondary"
                disabled={busy}
                onClick={() => onDecide('changes_requested', comment.trim() || undefined)}
              >
                {busy ? copy.chat.submittingChanges : copy.chat.applyChange}
              </button>
            </span>
          </div>
        </div>
      ) : stopConfirm ? (
        <div className="cp-stop-confirm" role="group" aria-label={copy.chat.stopConfirmAria}>
          <span>{copy.chat.stopConfirmPrompt}</span>
          <span className="flex items-center gap-2">
            <button
              type="button"
              className="slip-btn slip-btn-primary"
              disabled={busy}
              onClick={() => onDecide('rejected')}
            >
              {busy ? copy.chat.stopping : copy.chat.stopConfirmBtn}
            </button>
            <button
              type="button"
              className="slip-btn slip-btn-quiet"
              disabled={busy}
              onClick={() => setStopConfirm(false)}
            >
              {copy.chat.keepGoing}
            </button>
          </span>
        </div>
      ) : (
        <div className="slip-card-footer-actions">
          <button
            type="button"
            className="slip-btn slip-btn-primary"
            disabled={busy}
            onClick={() => onDecide('approved')}
          >
            {busy
              ? copy.chat.sendingResponding
              : merged || paymentReconfirm
                ? copy.chat.confirmAndPay
                : copy.chat.yesContinue}
          </button>
          {allowComment ? (
            <button
              type="button"
              className="slip-btn slip-btn-secondary"
              disabled={busy}
              onClick={() => setCommentOpen(true)}
            >
              {copy.chat.changeSomething}
            </button>
          ) : null}
          <button
            type="button"
            className="slip-btn slip-btn-quiet"
            disabled={busy}
            onClick={() => setStopConfirm(true)}
          >
            {copy.chat.stopHere}
          </button>
        </div>
      )}
      {error ? (
        <div className="cp-decision-error" role="alert">
          {error}
        </div>
      ) : null}
      <div className="slip-card-hint">{copy.chat.checkpointHint}</div>
    </div>
  );
}

export interface CheckpointDetailSectionProps {
  readonly checkpoint: HumanCheckpointRecord;
  readonly locale: LocaleCode;
  readonly timezone?: string | undefined;
  readonly nowMs: number;
  readonly busy?: boolean | undefined;
  readonly error?: string | null | undefined;
  readonly onDecide?: ((decision: CheckpointDecision, comment?: string) => void) | undefined;
  readonly onOpenAttachment?: ((libraryItemId: string) => void) | undefined;
  readonly compact?: boolean | undefined;
}

export function CheckpointDetailSection({
  checkpoint,
  locale,
  nowMs,
  busy = false,
  error = null,
  onDecide,
  onOpenAttachment,
  compact = false,
}: CheckpointDetailSectionProps) {
  const copy = getCopy(locale);
  const pending = checkpoint.status === 'pending';
  const waitHint = formatLongPendingHint(checkpoint.created_at, nowMs, locale);
  const kindLabel =
    checkpoint.kind === 'spend'
      ? copy.chat.checkpointKindSpend
      : checkpoint.kind === 'aesthetic'
        ? copy.chat.checkpointKindLook
        : checkpoint.kind === 'direction'
          ? copy.chat.checkpointKindDirection
          : checkpoint.kind === 'plan'
            ? copy.chat.checkpointKindPlan
            : checkpoint.kind === 'delivery'
              ? copy.chat.checkpointKindDelivery
              : copy.chat.checkpointKindDefault;
  const statusLabel = pending
    ? copy.chat.checkpointStatusWaiting
    : checkpoint.status === 'approved'
      ? copy.chat.checkpointStatusApproved
      : checkpoint.status === 'changes_requested'
        ? copy.chat.checkpointStatusChanges
        : checkpoint.status === 'rejected'
          ? copy.chat.checkpointStatusStopped
          : copy.chat.checkpointStatusCancelled;
  return (
    <div className="cp-detail-section space-y-3" data-checkpoint-id={checkpoint.id}>
      <div className="flex items-center gap-2 flex-wrap text-xs">
        <span className="request-chip">{kindLabel}</span>
        <span
          className="request-chip"
          style={{
            color:
              checkpoint.status === 'approved'
                ? 'var(--ailora-accent-sage)'
                : pending
                  ? 'var(--ailora-accent-amber)'
                  : 'var(--ailora-text-secondary)',
          }}
        >
          {statusLabel}
        </span>
        {checkpoint.created_at ? (
          <span style={{ color: 'var(--ailora-text-muted)' }}>
            {copy.chat.waitedPrefix}
            {formatWaitElapsed(checkpoint.created_at, nowMs, locale)}
          </span>
        ) : null}
        {pending && waitHint ? <span className="cp-wait-hint">{waitHint}</span> : null}
      </div>
      <CheckpointPromptBlock prompt={checkpoint.prompt} locale={locale} />
      <SpendSummaryBlock
        spend={checkpoint.spend}
        locale={locale}
        merged={checkpoint.merged_payment === true}
        payment={checkpoint.payment_approval ?? checkpoint.payment_request ?? null}
      />
      <CheckpointEvidenceGrid
        evidence={checkpoint.evidence}
        locale={locale}
        onOpenAttachment={onOpenAttachment}
      />
      {checkpoint.decision_comment ? (
        <div className="cp-decision-comment">
          <span className="slip-detail-label">{copy.chat.decisionCommentLabel}</span>
          <span>{checkpoint.decision_comment}</span>
        </div>
      ) : null}
      {pending && onDecide ? (
        <CheckpointDecisionButtons
          allowComment={checkpoint.allow_comment}
          merged={checkpoint.merged_payment === true}
          paymentReconfirm={false}
          locale={locale}
          busy={busy}
          error={error}
          onDecide={onDecide}
        />
      ) : null}
      {!compact && pending && !onDecide ? (
        <div className="cp-evidence-note">{copy.chat.checkpointDetailHint}</div>
      ) : null}
    </div>
  );
}

export interface CheckpointCardProps {
  readonly slip: EphemeralSlipPayload;
  readonly locale: LocaleCode;
  readonly nowMs: number;
  readonly busy: boolean;
  readonly error: string | null;
  readonly onDecide: (decision: CheckpointDecision, comment?: string) => void;
  readonly onOpenAttachment?: ((libraryItemId: string) => void) | undefined;
}

export function CheckpointCard({
  slip,
  locale,
  nowMs,
  busy,
  error,
  onDecide,
  onOpenAttachment,
}: CheckpointCardProps) {
  const copy = getCopy(locale);
  const merged = slip.merged_payment === true;
  const waitHint = formatLongPendingHint(slip.created_at, nowMs, locale);
  const kindLabel =
    slip.checkpoint_kind === 'spend'
      ? copy.chat.checkpointCardKindSpend
      : slip.checkpoint_kind === 'aesthetic'
        ? copy.chat.checkpointCardKindLook
        : slip.checkpoint_kind === 'direction'
          ? copy.chat.checkpointCardKindDirection
          : slip.checkpoint_kind === 'plan'
            ? copy.chat.checkpointCardKindPlan
            : slip.checkpoint_kind === 'delivery'
              ? copy.chat.checkpointCardKindDelivery
              : copy.chat.checkpointCardKindDefault;
  return (
    <div
      className="ephemeral-slip slip-card cp-card"
      data-slip-kind="checkpoint"
      data-checkpoint-id={slip.checkpoint_id}
      data-merged-payment={merged ? 'true' : 'false'}
    >
      <div className="slip-card-header">
        <div className="slip-card-heading">
          <span className="slip-card-eyebrow">
            {formatChatCopy(copy.chat.checkpointEyebrow, { kind: kindLabel })}
          </span>
          <div className="slip-card-title ailora-serif">
            {slip.title || copy.chat.checkpointWord}
          </div>
        </div>
        {waitHint ? <span className="cp-wait-hint">{waitHint}</span> : null}
      </div>
      <SoftScrollArea shellClassName="slip-card-body-shell" className="slip-card-body">
        <div className="space-y-3">
          {slip.prompt ? <CheckpointPromptBlock prompt={slip.prompt} locale={locale} /> : null}
          <SpendSummaryBlock
            spend={slip.spend}
            locale={locale}
            merged={merged}
            payment={slip.payment_approval ?? null}
          />
          {slip.payment_reconfirm ? (
            <div className="cp-merged-payment">{copy.chat.paymentReconfirmNotice}</div>
          ) : null}
          {slip.evidence && slip.evidence.length > 0 ? (
            <CheckpointEvidenceGrid
              evidence={slip.evidence}
              locale={locale}
              onOpenAttachment={onOpenAttachment}
            />
          ) : null}
        </div>
      </SoftScrollArea>
      <div className="slip-card-footer">
        <CheckpointDecisionButtons
          allowComment={slip.allow_comment !== false}
          merged={merged}
          paymentReconfirm={slip.payment_reconfirm === true}
          locale={locale}
          busy={busy}
          error={error}
          onDecide={onDecide}
        />
      </div>
    </div>
  );
}

export default CheckpointCard;

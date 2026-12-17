import { useState } from 'react';
import {
  FilePdf,
  FileText,
  FilmStrip as Film,
  LinkSimple,
  SpeakerHigh,
  WarningCircle as AlertCircle,
} from '@phosphor-icons/react';
import type {
  CheckpointEvidenceRef,
  CheckpointPaymentApproval,
  CheckpointSpend,
  EphemeralSlipPayload,
  HumanCheckpointRecord,
  LocaleCode,
} from '../lib/types.js';
import { formatLongPendingHint, formatWaitElapsed } from '../lib/request-queue.js';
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

function InvalidEvidence({ locale }: { readonly locale: LocaleCode }) {
  const isEn = locale === 'en-US';
  return (
    <span className="cp-evidence-invalid" role="note">
      <AlertCircle size={16} aria-hidden="true" />
      <span>{isEn ? 'Evidence is no longer available to preview.' : '证据已失效，无法预览'}</span>
    </span>
  );
}

export function CheckpointEvidenceGrid({
  evidence,
  locale,
  onOpenAttachment,
}: CheckpointEvidenceGridProps) {
  const isEn = locale === 'en-US';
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
                aria-label={isEn ? `Open ${item.title}` : `查看 ${item.title}`}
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
  const isEn = locale === 'en-US';
  const hasSpend =
    spend && (spend.amount !== undefined || spend.currency || spend.target || spend.balance_text);
  if (!hasSpend && !merged) return null;
  const amountLabel =
    spend?.amount !== undefined
      ? `${spend.currency ?? ''} ${spend.amount}`.trim()
      : isEn
        ? 'Amount not stated'
        : '未写明确切金额';
  return (
    <div className="cp-spend-block">
      <div className="slip-detail-list">
        {spend?.target ? (
          <div className="slip-detail-row">
            <span className="slip-detail-label">{isEn ? 'Target' : '目标'}</span>
            <span className="slip-detail-value">{spend.target}</span>
          </div>
        ) : null}
        {hasSpend ? (
          <div className="slip-detail-row">
            <span className="slip-detail-label">{isEn ? 'This time' : '本次金额'}</span>
            <span className="slip-detail-value">{amountLabel}</span>
          </div>
        ) : null}
        {spend?.balance_text ? (
          <div className="slip-detail-row">
            <span className="slip-detail-label">{isEn ? 'From page' : '页面所示'}</span>
            <span className="slip-detail-value">
              {spend.balance_text}
              <span className="cp-spend-source">
                {isEn
                  ? ' · copied from the page, for reference only'
                  : '（来自页面文本，仅供参考）'}
              </span>
            </span>
          </div>
        ) : null}
      </div>
      {merged ? (
        <div className="cp-merged-payment" data-testid="checkpoint-merged-payment">
          <div className="cp-merged-title">
            {isEn ? 'Payment confirmation needed as well' : '同时需要确认支付'}
          </div>
          <div className="slip-detail-list">
            <div className="slip-detail-row">
              <span className="slip-detail-label">{isEn ? 'Destination' : '去向'}</span>
              <span className="slip-detail-value">
                {payment?.destination || spend?.target || '—'}
              </span>
            </div>
            <div className="slip-detail-row">
              <span className="slip-detail-label">{isEn ? 'Risk' : '风险'}</span>
              <span className="slip-detail-value">
                {isEn ? 'High · this once only · valid 15 minutes' : '高 · 仅本次 · 15 分钟内有效'}
              </span>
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
  const isEn = locale === 'en-US';
  const [commentOpen, setCommentOpen] = useState(false);
  const [comment, setComment] = useState('');
  const [stopConfirm, setStopConfirm] = useState(false);
  return (
    <div className="space-y-2.5">
      {commentOpen ? (
        <div className="space-y-2">
          <textarea
            aria-label={isEn ? 'Change request' : '修改意见'}
            className="slip-text-input w-full min-h-[76px]"
            maxLength={2000}
            value={comment}
            onChange={(e) => setComment(e.target.value)}
            placeholder={
              isEn
                ? 'What should change? Leave blank to ask for a higher-quality pass.'
                : '想怎么改？不写也会按更高质量再调整。'
            }
          />
          <div className="flex items-center justify-between gap-2 text-xs">
            <span style={{ color: 'var(--ailora-text-muted)' }}>{comment.length}/2000</span>
            <span className="flex items-center gap-2">
              <button
                type="button"
                className="slip-btn slip-btn-quiet"
                disabled={busy}
                onClick={() => setCommentOpen(false)}
              >
                {isEn ? 'Hide' : '收起'}
              </button>
              <button
                type="button"
                className="slip-btn slip-btn-secondary"
                disabled={busy}
                onClick={() => onDecide('changes_requested', comment.trim() || undefined)}
              >
                {busy
                  ? isEn
                    ? 'Sending…'
                    : '正在提交…'
                  : isEn
                    ? 'Ask for this change'
                    : '按这个改'}
              </button>
            </span>
          </div>
        </div>
      ) : stopConfirm ? (
        <div
          className="cp-stop-confirm"
          role="group"
          aria-label={isEn ? 'Confirm stop' : '确认先停下'}
        >
          <span>
            {isEn
              ? 'Stop here? This task will stop and wait no longer.'
              : '确定先停下吗？这件事会停在这里。'}
          </span>
          <span className="flex items-center gap-2">
            <button
              type="button"
              className="slip-btn slip-btn-primary"
              disabled={busy}
              onClick={() => onDecide('rejected')}
            >
              {busy ? (isEn ? 'Stopping…' : '正在停下…') : isEn ? 'Stop it' : '确定停下'}
            </button>
            <button
              type="button"
              className="slip-btn slip-btn-quiet"
              disabled={busy}
              onClick={() => setStopConfirm(false)}
            >
              {isEn ? 'Keep going' : '再想想'}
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
              ? isEn
                ? 'Sending…'
                : '正在回应…'
              : merged || paymentReconfirm
                ? isEn
                  ? 'Confirm and pay'
                  : '确认并支付'
                : isEn
                  ? 'Yes, continue'
                  : '可以，继续'}
          </button>
          {allowComment ? (
            <button
              type="button"
              className="slip-btn slip-btn-secondary"
              disabled={busy}
              onClick={() => setCommentOpen(true)}
            >
              {isEn ? 'Change something' : '改一下'}
            </button>
          ) : null}
          <button
            type="button"
            className="slip-btn slip-btn-quiet"
            disabled={busy}
            onClick={() => setStopConfirm(true)}
          >
            {isEn ? 'Stop here' : '先停下'}
          </button>
        </div>
      )}
      {error ? (
        <div className="cp-decision-error" role="alert">
          {error}
        </div>
      ) : null}
      <div className="slip-card-hint">
        {isEn
          ? 'One tap is enough. Your decision goes straight to the waiting task.'
          : '点一下就好。你的决定会直接告诉正在等的事。'}
      </div>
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
  const isEn = locale === 'en-US';
  const pending = checkpoint.status === 'pending';
  const waitHint = formatLongPendingHint(checkpoint.created_at, nowMs, locale);
  const kindLabel =
    checkpoint.kind === 'spend'
      ? isEn
        ? 'Spend'
        : '花费'
      : checkpoint.kind === 'aesthetic'
        ? isEn
          ? 'Look'
          : '审美'
        : checkpoint.kind === 'direction'
          ? isEn
            ? 'Direction'
            : '方向'
          : checkpoint.kind === 'plan'
            ? isEn
              ? 'Plan'
              : '方案'
            : checkpoint.kind === 'delivery'
              ? isEn
                ? 'Delivery'
                : '交付'
              : isEn
                ? 'Checkpoint'
                : '确认';
  const statusLabel = pending
    ? isEn
      ? 'Waiting for you'
      : '等你确认'
    : checkpoint.status === 'approved'
      ? isEn
        ? 'Approved'
        : '已同意'
      : checkpoint.status === 'changes_requested'
        ? isEn
          ? 'Changes requested'
          : '已提修改'
        : checkpoint.status === 'rejected'
          ? isEn
            ? 'Stopped'
            : '已停下'
          : isEn
            ? 'Cancelled'
            : '已取消';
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
            {isEn ? 'waited ' : '已等 '}
            {formatWaitElapsed(checkpoint.created_at, nowMs, locale)}
          </span>
        ) : null}
        {pending && waitHint ? <span className="cp-wait-hint">{waitHint}</span> : null}
      </div>
      <p className="slip-lead-text whitespace-pre-wrap">{checkpoint.prompt}</p>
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
          <span className="slip-detail-label">{isEn ? 'Your note' : '你的意见'}</span>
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
        <div className="cp-evidence-note">
          {isEn ? 'Open the dialogue or footprint to decide.' : '可在对话卡片或足迹详情里回应。'}
        </div>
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
  const isEn = locale === 'en-US';
  const merged = slip.merged_payment === true;
  const waitHint = formatLongPendingHint(slip.created_at, nowMs, locale);
  const kindLabel =
    slip.checkpoint_kind === 'spend'
      ? isEn
        ? 'Spend checkpoint'
        : '花费确认'
      : slip.checkpoint_kind === 'aesthetic'
        ? isEn
          ? 'Look checkpoint'
          : '请你确认风格'
        : slip.checkpoint_kind === 'direction'
          ? isEn
            ? 'Direction checkpoint'
            : '请你确认方向'
          : slip.checkpoint_kind === 'plan'
            ? isEn
              ? 'Plan checkpoint'
              : '请你确认方案'
            : isEn
              ? 'Checkpoint'
              : '请你确认';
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
            {isEn ? 'Checkpoint' : '请你确认'} · {kindLabel}
          </span>
          <div className="slip-card-title ailora-serif">{slip.title || '请你确认'}</div>
        </div>
        {waitHint ? <span className="cp-wait-hint">{waitHint}</span> : null}
      </div>
      <SoftScrollArea shellClassName="slip-card-body-shell" className="slip-card-body">
        <div className="space-y-3">
          {slip.prompt ? <p className="slip-lead-text whitespace-pre-wrap">{slip.prompt}</p> : null}
          <SpendSummaryBlock
            spend={slip.spend}
            locale={locale}
            merged={merged}
            payment={slip.payment_approval ?? null}
          />
          {slip.payment_reconfirm ? (
            <div className="cp-merged-payment">
              {isEn
                ? 'The payment confirmation expired. Confirm this payment again for the same target, amount and currency; the spend checkpoint stays approved.'
                : '支付确认已过期，请重新确认本次支付：同一目标、金额与币种，15 分钟内有效；花费检查点仍然有效。'}
            </div>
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

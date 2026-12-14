import { useEffect, useRef } from 'react';
import {
  AlertCircle,
  Check,
  ChevronRight,
  Clock,
  FileDiff,
  Loader2,
  ShieldAlert,
  X,
} from 'lucide-react';
import type { CopyBundle } from '../lib/i18n.js';
import { handleDialogBackdropDismiss } from '../lib/motion.js';
import type { LocaleCode, RequestDetailPayload, RequestEntry } from '../lib/types.js';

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
}

function parseSelectedValues(answers: unknown, questionId: string): string[] {
  const collect = (raw: unknown): string[] => {
    if (raw === null || raw === undefined) return [];
    if (typeof raw === 'string') return [raw];
    if (typeof raw === 'number' || typeof raw === 'boolean') return [String(raw)];
    if (Array.isArray(raw)) return raw.flatMap(collect);
    if (typeof raw === 'object') {
      const obj = raw as Record<string, unknown>;
      const out: string[] = [];
      for (const key of ['value', 'id', 'label', 'selected', 'answer']) {
        if (obj[key] !== undefined) out.push(...collect(obj[key]));
      }
      return out;
    }
    return [];
  };
  if (answers && typeof answers === 'object' && !Array.isArray(answers)) {
    const map = answers as Record<string, unknown>;
    const direct = map[questionId];
    if (direct !== undefined) return collect(direct);
    const byAnswer = map['answers'];
    if (byAnswer && typeof byAnswer === 'object' && !Array.isArray(byAnswer)) {
      const nested = (byAnswer as Record<string, unknown>)[questionId];
      if (nested !== undefined) return collect(nested);
    }
    const keys = Object.keys(map);
    if (keys.length === 1 && map[keys[0]!] !== undefined) return collect(map[keys[0]!]);
  }
  return collect(answers);
}

function formatDate(iso: string | null | undefined, locale: LocaleCode, timezone: string): string {
  if (!iso) return '—';
  try {
    return new Intl.DateTimeFormat(locale, {
      year: 'numeric',
      month: 'short',
      day: 'numeric',
      hour: '2-digit',
      minute: '2-digit',
      timeZone: timezone || undefined,
    }).format(new Date(iso));
  } catch {
    return iso;
  }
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
}: RequestDetailDialogProps) {
  const ref = useRef<HTMLDialogElement | null>(null);
  const isEn = locale === 'en-US';

  useEffect(() => {
    const el = ref.current;
    if (!el) return;
    if (open && !el.open && typeof el.showModal === 'function') {
      el.showModal();
    } else if (!open && el.open) {
      el.close();
    }
  }, [open]);

  const statusLabel = (status: RequestEntry['status']): string => {
    const map = copy.requestStatus as Record<string, string>;
    return map[status] ?? status;
  };

  const statusTone = (status: RequestEntry['status']) => {
    if (status === 'approved' || status === 'answered') {
      return {
        bg: 'rgba(61, 116, 87, 0.14)',
        fg: 'var(--ailora-accent-sage)',
      };
    }
    if (status === 'denied' || status === 'rejected' || status === 'stale') {
      return {
        bg: 'rgba(179, 69, 59, 0.14)',
        fg: 'var(--ailora-accent-danger)',
      };
    }
    if (status === 'pending') {
      return {
        bg: 'rgba(176, 116, 40, 0.15)',
        fg: 'var(--ailora-accent-amber)',
      };
    }
    return {
      bg: 'var(--ailora-surface-subtle)',
      fg: 'var(--ailora-text-muted)',
    };
  };

  const dialogProps: Record<string, unknown> = { closedby: 'any' };
  const tone = detail ? statusTone(detail.status) : null;

  return (
    <dialog
      ref={ref}
      aria-label={detail?.title ?? copy.companionTabRequests}
      className="ailora-dialog ailora-dialog-request"
      onCancel={(e) => {
        e.preventDefault();
        onClose();
      }}
      onClick={(e) => handleDialogBackdropDismiss(ref.current, e, onClose)}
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
                className="inline-flex items-center gap-1.5 rounded-full px-2.5 py-0.5 text-[11px] font-medium"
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
            className="icon-btn min-w-[36px] min-h-[36px] shrink-0"
          >
            <X size={17} aria-hidden="true" />
          </button>
        </div>

        <div className="flex-1 min-h-0 overflow-y-auto px-6 py-5 ailora-scroll space-y-5">
          {loading && !detail ? (
            <div
              className="py-10 flex flex-col items-center gap-2 text-xs"
              style={{ color: 'var(--ailora-text-muted)' }}
            >
              <Loader2 size={16} className="animate-spin" aria-hidden="true" />
              <span>{isEn ? 'Opening the record…' : '正在翻看这张请示…'}</span>
            </div>
          ) : null}

          {detail ? (
            <>
              <div
                className="flex flex-wrap items-center gap-x-4 gap-y-1.5 text-[11px]"
                style={{ color: 'var(--ailora-text-muted)' }}
              >
                <span className="inline-flex items-center gap-1">
                  <Clock size={11} aria-hidden="true" />
                  {isEn ? 'Asked ' : '递出 '}
                  {formatDate(detail.created_at, locale, timezone)}
                </span>
                {detail.decided_at ? (
                  <span>
                    {isEn ? 'Decided ' : '定于 '}
                    {formatDate(detail.decided_at, locale, timezone)}
                  </span>
                ) : null}
                {detail.expires_at ? (
                  <span>
                    {isEn ? 'Expires ' : '有效至 '}
                    {formatDate(detail.expires_at, locale, timezone)}
                  </span>
                ) : null}
              </div>

              {detail.questions.length > 0 ? (
                <section className="space-y-3">
                  {detail.questions.map((q) => {
                    const selectedValues = parseSelectedValues(detail.answers, q.id);
                    const labelMatches = (label: string, id: string) =>
                      selectedValues.some(
                        (v) => v === id || v === label || (typeof v === 'string' && v.includes(id)),
                      );
                    const singleLabel = detail.selected_label;
                    const singleValue = detail.selected_value;
                    return (
                      <div
                        key={q.id}
                        className="rounded-2xl px-4 py-3.5 space-y-2.5"
                        style={{
                          background: 'var(--ailora-surface-elevated)',
                          border: '1px solid var(--ailora-border-subtle)',
                        }}
                      >
                        <div className="ailora-serif text-sm font-medium leading-relaxed">
                          {q.prompt}
                        </div>
                        {q.options && q.options.length > 0 ? (
                          <ul className="space-y-1.5 list-none p-0 m-0">
                            {q.options.map((opt) => {
                              const chosen =
                                labelMatches(opt.label, opt.id) ||
                                singleValue === opt.id ||
                                singleLabel === opt.label;
                              return (
                                <li
                                  key={opt.id}
                                  data-selected={chosen ? 'true' : 'false'}
                                  className="flex items-start gap-2 rounded-xl px-3 py-2 text-xs"
                                  style={{
                                    background: chosen
                                      ? 'rgba(61, 116, 87, 0.1)'
                                      : 'var(--ailora-surface-paper)',
                                    border: chosen
                                      ? '1px solid rgba(61, 116, 87, 0.28)'
                                      : '1px solid var(--ailora-border-subtle)',
                                  }}
                                >
                                  <span className="mt-0.5 shrink-0" aria-hidden="true">
                                    {chosen ? (
                                      <Check
                                        size={12}
                                        strokeWidth={2.5}
                                        style={{ color: 'var(--ailora-accent-sage)' }}
                                      />
                                    ) : (
                                      <span
                                        className="inline-block h-3 w-3 rounded-full"
                                        style={{
                                          border: '1px solid var(--ailora-border-strong)',
                                        }}
                                      />
                                    )}
                                  </span>
                                  <span className="min-w-0 flex-1 leading-snug">
                                    <span className={chosen ? 'font-medium' : ''}>{opt.label}</span>
                                    {opt.meta ? (
                                      <span
                                        className="block mt-0.5 text-[11px]"
                                        style={{ color: 'var(--ailora-text-muted)' }}
                                      >
                                        {opt.meta}
                                      </span>
                                    ) : null}
                                  </span>
                                </li>
                              );
                            })}
                          </ul>
                        ) : (
                          <div
                            className="rounded-xl px-3 py-2 text-xs leading-relaxed"
                            style={{
                              background: 'var(--ailora-surface-paper)',
                              border: '1px solid var(--ailora-border-subtle)',
                            }}
                          >
                            {selectedValues.length > 0 ? (
                              selectedValues.join(isEn ? ', ' : '、')
                            ) : (
                              <span style={{ color: 'var(--ailora-text-muted)' }}>
                                {isEn ? 'No answer recorded.' : '没有留下回答'}
                              </span>
                            )}
                          </div>
                        )}
                      </div>
                    );
                  })}
                  {detail.questions.every((q) => !q.options || q.options.length === 0) &&
                  detail.answers ? (
                    <div className="text-xs" style={{ color: 'var(--ailora-text-secondary)' }}>
                      {typeof detail.answers === 'string'
                        ? detail.answers
                        : JSON.stringify(detail.answers)}
                    </div>
                  ) : null}
                </section>
              ) : detail.answers ? (
                <section
                  className="rounded-2xl px-4 py-3.5 text-xs leading-relaxed"
                  style={{
                    background: 'var(--ailora-surface-elevated)',
                    border: '1px solid var(--ailora-border-subtle)',
                    color: 'var(--ailora-text-primary)',
                  }}
                >
                  {typeof detail.answers === 'string'
                    ? detail.answers
                    : Array.isArray(detail.answers)
                      ? detail.answers.map(String).join(isEn ? ', ' : '、')
                      : JSON.stringify(detail.answers)}
                </section>
              ) : null}

              {detail.approval ? (
                <section
                  className="rounded-2xl px-4 py-3.5 space-y-3"
                  style={{
                    background: 'var(--ailora-surface-elevated)',
                    border: '1px solid var(--ailora-border-subtle)',
                  }}
                >
                  <div className="flex items-center gap-2 text-xs font-medium">
                    <ShieldAlert
                      size={14}
                      aria-hidden="true"
                      style={{ color: 'var(--ailora-accent-amber)' }}
                    />
                    <span>{isEn ? 'Approval details' : '许可详情'}</span>
                  </div>
                  <dl className="grid grid-cols-1 sm:grid-cols-2 gap-x-4 gap-y-2.5 m-0 text-xs">
                    <div>
                      <dt className="text-[11px]" style={{ color: 'var(--ailora-text-muted)' }}>
                        {isEn ? 'Scope' : '范围'}
                      </dt>
                      <dd className="m-0 mt-0.5">
                        {detail.approval.scope === 'once'
                          ? isEn
                            ? 'This once'
                            : '仅这一次'
                          : detail.approval.scope === 'run'
                            ? isEn
                              ? 'This task'
                              : '这件事'
                            : isEn
                              ? 'Ongoing'
                              : '长期许可'}
                      </dd>
                    </div>
                    <div>
                      <dt className="text-[11px]" style={{ color: 'var(--ailora-text-muted)' }}>
                        {isEn ? 'Care level' : '轻重'}
                      </dt>
                      <dd className="m-0 mt-0.5">
                        {detail.approval.risk_tier === 'high'
                          ? isEn
                            ? 'High'
                            : '要紧'
                          : detail.approval.risk_tier === 'medium'
                            ? isEn
                              ? 'Medium'
                              : '适中'
                            : isEn
                              ? 'Low'
                              : '轻'}
                      </dd>
                    </div>
                    <div>
                      <dt className="text-[11px]" style={{ color: 'var(--ailora-text-muted)' }}>
                        {isEn ? 'Channel' : '经由'}
                      </dt>
                      <dd className="m-0 mt-0.5 break-words">{detail.approval.connector}</dd>
                    </div>
                    <div>
                      <dt className="text-[11px]" style={{ color: 'var(--ailora-text-muted)' }}>
                        {isEn ? 'Destination' : '去处'}
                      </dt>
                      <dd className="m-0 mt-0.5 break-words">{detail.approval.destination}</dd>
                    </div>
                  </dl>
                  <div className="text-xs leading-relaxed">{detail.approval.impact_summary}</div>
                  {detail.approval.script_preview ? (
                    <pre
                      className="m-0 rounded-xl p-3 text-[11px] leading-relaxed overflow-x-auto"
                      style={{
                        background: 'var(--ailora-surface-paper)',
                        border: '1px solid var(--ailora-border-subtle)',
                        whiteSpace: 'pre-wrap',
                        wordBreak: 'break-word',
                      }}
                    >
                      {detail.approval.script_preview}
                    </pre>
                  ) : null}
                </section>
              ) : null}

              {detail.proposal ? (
                <section
                  className="rounded-2xl px-4 py-3.5 space-y-3"
                  style={{
                    background: 'var(--ailora-surface-elevated)',
                    border: '1px solid var(--ailora-border-subtle)',
                  }}
                >
                  <div className="flex items-center gap-2 text-xs font-medium">
                    <FileDiff
                      size={14}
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
                    <p className="m-0 text-xs leading-relaxed">{detail.proposal.reason_md}</p>
                  ) : null}
                  <pre
                    className="m-0 rounded-xl p-3 text-[11px] leading-relaxed overflow-x-auto"
                    style={{
                      background: 'var(--ailora-surface-paper)',
                      border: '1px solid var(--ailora-border-subtle)',
                      whiteSpace: 'pre-wrap',
                      wordBreak: 'break-word',
                    }}
                  >
                    {detail.proposal.diff_md}
                  </pre>
                  {detail.proposal.status === 'pending' && onDecideProposal ? (
                    <div className="flex items-center gap-2">
                      <button
                        type="button"
                        onClick={() =>
                          void onDecideProposal(detail.proposal!.id, 'approve').catch(
                            () => undefined,
                          )
                        }
                        className="rounded-xl px-4 py-2 text-xs font-medium border-0 cursor-pointer"
                        style={{
                          background: 'var(--ailora-accent-seal)',
                          color: 'var(--ailora-accent-seal-ink)',
                        }}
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
                        className="rounded-xl px-4 py-2 text-xs border cursor-pointer"
                        style={{
                          background: 'transparent',
                          borderColor: 'var(--ailora-border-general, var(--ailora-border-subtle))',
                          color: 'var(--ailora-text-secondary)',
                        }}
                      >
                        {isEn ? 'Keep as is' : '暂不改动'}
                      </button>
                    </div>
                  ) : (
                    <div className="text-[11px]" style={{ color: 'var(--ailora-text-muted)' }}>
                      {statusLabel(detail.proposal.status as RequestEntry['status'])}
                    </div>
                  )}
                </section>
              ) : null}

              {detail.run && onOpenRun ? (
                <button
                  type="button"
                  onClick={() => onOpenRun(detail.run!.id)}
                  className="w-full flex items-center justify-between gap-3 rounded-2xl px-4 py-3 text-left border-0 cursor-pointer"
                  style={{
                    background: 'var(--ailora-surface-elevated)',
                    border: '1px solid var(--ailora-border-subtle)',
                    color: 'var(--ailora-text-primary)',
                  }}
                >
                  <span className="min-w-0">
                    <span
                      className="block text-[11px]"
                      style={{ color: 'var(--ailora-text-muted)' }}
                    >
                      {isEn ? 'Linked task' : '关联的事情'}
                    </span>
                    <span className="block truncate text-xs font-medium mt-0.5">
                      {detail.run.title}
                    </span>
                  </span>
                  <ChevronRight size={14} aria-hidden="true" />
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
                  className="w-full rounded-xl px-4 py-2.5 text-xs font-medium border-0 cursor-pointer"
                  style={{
                    background: 'var(--ailora-surface-subtle)',
                    color: 'var(--ailora-text-secondary)',
                  }}
                >
                  {isEn ? 'Back to dialogue' : '回到对话里回应'}
                </button>
              ) : null}

              {detail.status !== 'pending' ? (
                <div
                  className="flex items-start gap-2 text-[11px] leading-relaxed"
                  style={{ color: 'var(--ailora-text-muted)' }}
                >
                  <AlertCircle size={12} className="mt-0.5 shrink-0" aria-hidden="true" />
                  <span>
                    {isEn
                      ? 'This request has settled; the slip left the dialogue and its record stays here.'
                      : '这张请示已经有了着落，案上的卡片已收回，记录留在请示册里。'}
                  </span>
                </div>
              ) : null}
            </>
          ) : null}
        </div>
      </div>
    </dialog>
  );
}

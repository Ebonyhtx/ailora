import { useEffect, useRef, useState } from 'react';
import { History, LoaderCircle as Loader2, X } from 'lucide-react';
import { ailoraApi } from '../lib/api.js';
import { formatLocalizedError } from '../lib/errors.js';
import { type CopyBundle } from '../lib/i18n.js';
import type { LibraryItemRecord, LibraryItemRevisionRecord, LocaleCode } from '../lib/types.js';
import { formatCollectionDate, formatLibraryBytes } from './collection-helpers.js';
import { useAiloraDialog } from './ui/useAiloraDialog.js';

const PREVIEW_CHARS = 4_000;

function summarizeRevision(revision: LibraryItemRevisionRecord, copy: CopyBundle): string {
  const summary = revision.summary;
  const collection = copy.collection;
  if (summary.kind === 'created') {
    return collection.revisionSummaryCreated(summary.lines_after, summary.chars_after);
  }
  const parts: string[] = [];
  if (summary.kind === 'restored' && summary.restored_from_rev !== undefined) {
    parts.push(collection.revisionSummaryRestoredFrom(summary.restored_from_rev));
  }
  if (summary.title_changed) {
    parts.push(
      collection.revisionSummaryTitleChanged(summary.title_before ?? '', summary.title_after),
    );
  }
  if (summary.added_lines > 0) {
    parts.push(collection.revisionSummaryAddedLines(summary.added_lines));
  }
  if (summary.removed_lines > 0) {
    parts.push(collection.revisionSummaryRemovedLines(summary.removed_lines));
  }
  if (summary.added_chars > 0) {
    parts.push(collection.revisionSummaryAddedChars(summary.added_chars));
  }
  if (summary.removed_chars > 0) {
    parts.push(collection.revisionSummaryRemovedChars(summary.removed_chars));
  }
  if (parts.length === 0) parts.push(collection.revisionSummaryChanged);
  return parts.join(' · ');
}

export function CollectionHistoryDialog({
  open,
  itemId,
  itemTitle,
  itemContentHash,
  copy,
  locale,
  timezone,
  onClose,
  onRestored,
}: {
  open: boolean;
  itemId: string | null;
  itemTitle: string;
  itemContentHash?: string | null | undefined;
  copy: CopyBundle;
  locale: LocaleCode;
  timezone: string;
  onClose: () => void;
  onRestored: (item: LibraryItemRecord) => void;
}) {
  const [revisions, setRevisions] = useState<readonly LibraryItemRevisionRecord[]>([]);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [reloadKey, setReloadKey] = useState(0);
  const [expandedRev, setExpandedRev] = useState<number | null>(null);
  const [details, setDetails] = useState<
    Record<
      number,
      {
        readonly loading: boolean;
        readonly text?: string | undefined;
        readonly truncated?: boolean | undefined;
        readonly error?: string | undefined;
      }
    >
  >({});
  const [pendingRestoreRev, setPendingRestoreRev] = useState<number | null>(null);
  const [restoringRev, setRestoringRev] = useState<number | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [actionError, setActionError] = useState<string | null>(null);

  const { ref, onCancel, onClickBackdrop, dialogProps } = useAiloraDialog(open, onClose);
  const activeItemIdRef = useRef<string | null>(itemId);

  useEffect(() => {
    activeItemIdRef.current = open ? itemId : null;
    setDetails({});
    setExpandedRev(null);
    setNotice(null);
    setActionError(null);
    setPendingRestoreRev(null);
    setRevisions([]);
    if (!open || !itemId) {
      setError(null);
      setLoading(false);
    }
  }, [open, itemId]);

  useEffect(() => {
    if (!open || !itemId) return;
    let cancelled = false;
    setLoading(true);
    setError(null);
    void ailoraApi
      .listLibraryRevisions(itemId)
      .then((res) => {
        if (cancelled) return;
        setRevisions(res.revisions ?? res.items ?? []);
      })
      .catch((err) => {
        if (cancelled) return;
        setRevisions([]);
        setError(formatLocalizedError(err, locale) || copy.collection.revisionHistoryError);
      })
      .finally(() => {
        if (!cancelled) setLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, [open, itemId, reloadKey, locale, copy.collection.revisionHistoryError]);

  const loadDetail = (rev: number) => {
    if (!itemId) return;
    const requestItemId = itemId;
    if (details[rev] && !details[rev]?.error) return;
    setDetails((prev) => ({ ...prev, [rev]: { loading: true } }));
    void ailoraApi
      .getLibraryRevision(requestItemId, rev)
      .then((res) => {
        if (activeItemIdRef.current !== requestItemId) return;
        const text = res.revision.content_text;
        setDetails((prev) => ({
          ...prev,
          [rev]: {
            loading: false,
            text: text.slice(0, PREVIEW_CHARS),
            truncated: text.length > PREVIEW_CHARS,
          },
        }));
      })
      .catch(() => {
        if (activeItemIdRef.current !== requestItemId) return;
        setDetails((prev) => ({
          ...prev,
          [rev]: { loading: false, error: copy.collection.revisionHistoryError },
        }));
      });
  };

  const handleToggleDetail = (rev: number) => {
    if (expandedRev === rev) {
      setExpandedRev(null);
      return;
    }
    setExpandedRev(rev);
    loadDetail(rev);
  };

  const handleRestore = async (rev: number) => {
    if (!itemId || restoringRev !== null) return;
    const requestItemId = itemId;
    setActionError(null);
    setRestoringRev(rev);
    try {
      const res = await ailoraApi.restoreLibraryRevision(requestItemId, rev);
      if (activeItemIdRef.current !== requestItemId) return;
      setNotice(
        res.unchanged ? copy.collection.revisionUnchanged : copy.collection.revisionRestored,
      );
      setPendingRestoreRev(null);
      onRestored(res.item);
      setReloadKey((value) => value + 1);
    } catch (err) {
      if (activeItemIdRef.current !== requestItemId) return;
      setActionError(formatLocalizedError(err, locale) || copy.collectionActionFailed);
    } finally {
      setRestoringRev(null);
    }
  };

  if (!itemId) return null;
  const latestRev = revisions[0]?.rev ?? 0;
  // Only mark the revision that matches the live item bytes + title as current; title-only or
  // unversioned overwrites leave the latest snapshot visibly not-current so restore stays possible.
  const currentRevision =
    itemContentHash !== undefined && itemContentHash !== null
      ? revisions.find(
          (revision) => revision.content_hash === itemContentHash && revision.title === itemTitle,
        )
      : revisions.find((revision) => revision.rev === latestRev);

  return (
    <dialog
      ref={ref}
      aria-label={copy.collection.revisionHistoryTitle}
      className="ailora-dialog ailora-dialog-wide"
      onCancel={onCancel}
      onClick={onClickBackdrop}
      {...dialogProps}
    >
      <div className="flex flex-col min-h-[300px] max-h-[84dvh]">
        <header
          className="flex items-center justify-between gap-2 px-5 py-3"
          style={{ borderBottom: '1px solid var(--ailora-border-subtle)' }}
        >
          <div className="flex items-center gap-2 min-w-0">
            <History size={17} aria-hidden="true" style={{ color: 'var(--ailora-text-muted)' }} />
            <span className="ailora-serif text-base font-medium truncate">
              {copy.collection.revisionHistoryTitle}
            </span>
            {itemTitle ? (
              <span className="text-xs truncate" style={{ color: 'var(--ailora-text-muted)' }}>
                · {itemTitle}
              </span>
            ) : null}
          </div>
          <button
            type="button"
            aria-label={copy.closeLabel}
            onClick={onClose}
            className="icon-btn min-h-[44px] min-w-[44px]"
          >
            <X size={18} aria-hidden="true" />
          </button>
        </header>

        <div className="flex-1 min-h-0 overflow-y-auto px-5 py-4 ailora-scroll space-y-3">
          {notice ? (
            <p
              role="status"
              className="rounded-xl px-3 py-2 text-xs m-0"
              style={{
                background: 'var(--ailora-surface-elevated)',
                border: '1px solid var(--ailora-border-subtle)',
                color: 'var(--ailora-accent-sage)',
              }}
            >
              {notice}
            </p>
          ) : null}
          {actionError ? (
            <p
              role="alert"
              className="rounded-xl px-3 py-2 text-xs m-0"
              style={{
                background: 'var(--ailora-surface-paper)',
                border: '1px solid var(--ailora-accent-danger)',
                color: 'var(--ailora-accent-danger)',
              }}
            >
              {actionError}
            </p>
          ) : null}

          {loading && revisions.length === 0 ? (
            <div
              role="status"
              aria-busy="true"
              className="flex items-center justify-center gap-2 py-6 text-xs"
              style={{ color: 'var(--ailora-text-muted)' }}
            >
              <Loader2
                size={15}
                className="animate-spin motion-reduce:animate-none"
                aria-hidden="true"
              />
              <span>{copy.collection.revisionHistoryLoading}</span>
            </div>
          ) : null}

          {error && revisions.length === 0 ? (
            <div
              role="alert"
              className="flex items-center justify-between gap-2 rounded-xl px-3 py-2 text-xs"
              style={{
                background: 'var(--ailora-surface-paper)',
                border: '1px solid var(--ailora-accent-danger)',
                color: 'var(--ailora-accent-danger)',
              }}
            >
              <span>{error}</span>
              <button
                type="button"
                onClick={() => setReloadKey((value) => value + 1)}
                className="ailora-btn ailora-btn-paper min-h-[44px] px-3 text-xs shrink-0"
              >
                {copy.retryAction}
              </button>
            </div>
          ) : null}

          {!loading && !error && revisions.length === 0 ? (
            <p
              className="text-xs m-0 py-4 text-center"
              style={{ color: 'var(--ailora-text-muted)' }}
            >
              {copy.collection.revisionHistoryEmpty}
            </p>
          ) : null}

          {revisions.length > 0 ? (
            <ul className="space-y-2 list-none p-0 m-0">
              {revisions.map((revision) => {
                const isCurrent = revision.rev === currentRevision?.rev;
                const isExpanded = expandedRev === revision.rev;
                const detail = details[revision.rev];
                const summaryText = summarizeRevision(revision, copy);
                return (
                  <li
                    key={revision.rev}
                    className="rounded-xl p-3 space-y-2"
                    style={{
                      background: isExpanded
                        ? 'var(--ailora-surface-paper)'
                        : 'var(--ailora-surface-elevated)',
                      border: isExpanded
                        ? '1px solid var(--ailora-accent-seal)'
                        : '1px solid var(--ailora-border-subtle)',
                    }}
                  >
                    <div className="flex flex-wrap items-start justify-between gap-2">
                      <div className="min-w-0 flex-1 space-y-1">
                        <div className="flex flex-wrap items-center gap-1.5">
                          <span className="text-xs font-medium ailora-serif">
                            {copy.collection.revisionVersionLabel(revision.rev)}
                          </span>
                          {isCurrent ? (
                            <span
                              className="rounded-full px-1.5 py-0.5 text-[10px] font-medium"
                              style={{
                                background: 'var(--ailora-surface-subtle)',
                                color: 'var(--ailora-text-secondary)',
                              }}
                            >
                              {copy.collection.revisionCurrentBadge}
                            </span>
                          ) : null}
                        </div>
                        <div className="text-sm ailora-serif" style={{ lineHeight: 1.55 }}>
                          {summaryText}
                        </div>
                        {revision.summary.excerpt_after ? (
                          <div
                            className="text-xs line-clamp-2"
                            style={{ color: 'var(--ailora-text-muted)' }}
                          >
                            {copy.collection.revisionSummaryExcerpt(revision.summary.excerpt_after)}
                          </div>
                        ) : null}
                        <div
                          className="text-[11px] tabular-nums"
                          style={{ color: 'var(--ailora-text-muted)' }}
                        >
                          {[
                            formatCollectionDate(revision.created_at, locale, timezone),
                            formatLibraryBytes(revision.bytes),
                            copy.collection.revisionSummaryCounts(revision.lines, revision.chars),
                          ]
                            .filter(Boolean)
                            .join(' · ')}
                        </div>
                      </div>
                      <div className="flex flex-wrap items-center gap-1.5 shrink-0">
                        <button
                          type="button"
                          onClick={() => handleToggleDetail(revision.rev)}
                          className="rounded-full px-3 min-h-[44px] text-xs border cursor-pointer"
                          style={{
                            background: 'transparent',
                            borderColor: 'var(--ailora-border-subtle)',
                            color: 'var(--ailora-text-secondary)',
                          }}
                        >
                          {isExpanded
                            ? copy.collection.revisionHideBtn
                            : copy.collection.revisionViewBtn}
                        </button>
                        {!isCurrent ? (
                          <button
                            type="button"
                            disabled={restoringRev !== null}
                            onClick={() => setPendingRestoreRev(revision.rev)}
                            className="rounded-full px-3 min-h-[44px] text-xs border cursor-pointer disabled:opacity-50"
                            style={{
                              background: 'var(--ailora-surface-paper)',
                              borderColor: 'var(--ailora-border-subtle)',
                              color: 'var(--ailora-text-primary)',
                            }}
                          >
                            {restoringRev === revision.rev
                              ? copy.collection.revisionRestoring
                              : copy.collection.revisionRestoreBtn}
                          </button>
                        ) : null}
                      </div>
                    </div>

                    {pendingRestoreRev === revision.rev ? (
                      <div
                        className="rounded-xl p-3 space-y-2"
                        style={{
                          background: 'var(--ailora-surface-paper)',
                          border: '1px solid var(--ailora-border-subtle)',
                        }}
                      >
                        <p
                          className="text-xs m-0"
                          style={{ color: 'var(--ailora-text-secondary)' }}
                        >
                          {copy.collection.revisionRestoreConfirm}
                        </p>
                        <div className="flex justify-end gap-2">
                          <button
                            type="button"
                            onClick={() => setPendingRestoreRev(null)}
                            className="rounded-full px-3 min-h-[44px] text-xs border-0 cursor-pointer"
                            style={{
                              background: 'var(--ailora-surface-subtle)',
                              color: 'var(--ailora-text-secondary)',
                            }}
                          >
                            {copy.cancelAction}
                          </button>
                          <button
                            type="button"
                            disabled={restoringRev !== null}
                            onClick={() => void handleRestore(revision.rev)}
                            className="ailora-btn ailora-btn-pine ailora-btn-sm rounded-full min-h-[44px]"
                          >
                            {restoringRev === revision.rev
                              ? copy.collection.revisionRestoring
                              : copy.collection.revisionRestoreBtn}
                          </button>
                        </div>
                      </div>
                    ) : null}

                    {isExpanded ? (
                      <div
                        className="rounded-lg p-3"
                        style={{
                          background: 'var(--ailora-surface-paper)',
                          border: '1px solid var(--ailora-border-subtle)',
                        }}
                      >
                        {detail?.loading ? (
                          <p className="text-xs m-0" style={{ color: 'var(--ailora-text-muted)' }}>
                            {copy.collection.revisionHistoryLoading}
                          </p>
                        ) : detail?.error ? (
                          <p
                            role="alert"
                            className="text-xs m-0"
                            style={{ color: 'var(--ailora-accent-danger)' }}
                          >
                            {detail.error}
                          </p>
                        ) : (
                          <>
                            {detail?.truncated ? (
                              <p
                                className="text-[11px] m-0 mb-1.5"
                                style={{ color: 'var(--ailora-text-muted)' }}
                              >
                                {copy.collection.revisionPreviewTruncated}
                              </p>
                            ) : null}
                            <pre className="ailora-mono text-[11px] leading-relaxed m-0 whitespace-pre-wrap break-words max-h-64 overflow-auto ailora-scroll">
                              {detail?.text ?? ''}
                            </pre>
                          </>
                        )}
                      </div>
                    ) : null}
                  </li>
                );
              })}
            </ul>
          ) : null}
        </div>
      </div>
    </dialog>
  );
}

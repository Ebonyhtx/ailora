import { useState } from 'react';
import { CircleNotch as Loader2, X } from '@phosphor-icons/react';
import { formatLocalizedError } from '../lib/errors.js';
import { type CopyBundle } from '../lib/i18n.js';
import type { LocaleCode, SearchResultPayload } from '../lib/types.js';
import { useAiloraDialog } from './ui/useAiloraDialog.js';

export { FootprintDetailDialog } from './FootprintDetailDialog.js';
export { CommitmentDetailDialog } from './CommitmentDetailDialog.js';
export { RequestDetailDialog } from './RequestDetailDialog.js';

function ModalShell({
  open,
  title,
  onClose,
  closeLabel,
  children,
}: {
  open: boolean;
  title: string;
  onClose: () => void;
  closeLabel: string;
  children: React.ReactNode;
}) {
  const { ref, onCancel, onClickBackdrop, dialogProps } = useAiloraDialog(open, onClose);

  return (
    <dialog
      ref={ref}
      aria-label={title}
      className="ailora-dialog"
      onCancel={onCancel}
      onClick={onClickBackdrop}
      {...dialogProps}
    >
      <div className="flex flex-col max-h-[86dvh]">
        <div
          className="flex items-center justify-between px-5 py-4"
          style={{ borderBottom: '1px solid var(--ailora-border-subtle)' }}
        >
          <h2 className="ailora-serif text-lg font-medium m-0">{title}</h2>
          <button type="button" onClick={onClose} aria-label={closeLabel} className="icon-btn">
            <X size={18} aria-hidden="true" className="ailora-sig sig-close" />
          </button>
        </div>
        <div className="flex-1 min-h-0 overflow-y-auto px-5 py-4 ailora-scroll">{children}</div>
      </div>
    </dialog>
  );
}

function localizedLibraryKind(
  artifactKind: string,
  mimeType: string,
  title: string,
  copy: CopyBundle,
): string {
  const mime = mimeType.toLowerCase();
  const name = title.toLowerCase();
  if (mime.startsWith('image/')) return copy.searchTypeImage;
  if (mime.startsWith('video/')) return copy.searchTypeVideo;
  if (mime.startsWith('audio/')) return copy.searchTypeAudio;
  if (artifactKind === 'html_preview' || mime.includes('html')) return copy.searchTypeApp;
  if (
    artifactKind === 'table' ||
    mime.includes('spreadsheet') ||
    mime.includes('csv') ||
    /\.(xlsx?|csv|tsv|ods)$/.test(name)
  ) {
    return copy.searchTypeSpreadsheet;
  }
  if (/\.(pptx?|key)$/.test(name) || mime.includes('presentation') || mime.includes('powerpoint')) {
    return copy.searchTypeSlides;
  }
  if (
    artifactKind === 'markdown' ||
    mime.includes('pdf') ||
    mime.includes('wordprocessingml') ||
    mime.includes('opendocument.text') ||
    mime.startsWith('text/') ||
    /\.(md|markdown|txt|rtf|docx?|odt|pdf)$/.test(name)
  ) {
    return copy.searchTypeDocument;
  }
  return copy.searchTypeFile;
}

export function SearchDialog({
  open,
  copy,
  locale,
  onClose,
  onRunSearch,
  onSelectThread,
  onSelectLibraryItem,
  onSelectBoard,
  onSelectGoal,
  onSelectFile,
}: {
  open: boolean;
  copy: CopyBundle;
  locale: LocaleCode;
  onClose: () => void;
  onRunSearch: (q: string) => Promise<SearchResultPayload>;
  onSelectThread: (threadId: string) => void;
  onSelectLibraryItem?: ((itemId: string) => void) | undefined;
  onSelectBoard?: ((boardId: string) => void) | undefined;
  onSelectGoal?: ((goalId: string) => void) | undefined;
  onSelectFile?: ((path: string) => void) | undefined;
}) {
  const [query, setQuery] = useState('');
  const [result, setResult] = useState<SearchResultPayload | null>(null);
  const [searching, setSearching] = useState(false);
  const [searchError, setSearchError] = useState<string | null>(null);
  const isEn = locale === 'en-US';
  const isMacPlatform =
    typeof navigator !== 'undefined' && /Mac|iPhone|iPad|iPod/i.test(navigator.platform || '');
  const shortcutHint = isMacPlatform ? copy.searchShortcutHintMac : copy.searchShortcutHintOther;

  const handleSearch = async (e: React.FormEvent) => {
    e.preventDefault();
    const trimmed = query.trim();
    if (!trimmed) return;
    setSearching(true);
    setSearchError(null);
    try {
      const data = await onRunSearch(trimmed);
      setResult(data);
    } catch (err) {
      setResult(null);
      const localized = formatLocalizedError(err, locale);
      setSearchError(localized || copy.searchErrorLabel);
    } finally {
      setSearching(false);
    }
  };

  const libraryResults = result?.library_items ?? [];
  const boardResults = result?.boards ?? [];
  const goalResults = result?.goals ?? [];
  const fileResults = result?.workspace_files ?? [];

  return (
    <ModalShell open={open} title={copy.navSearch} onClose={onClose} closeLabel={copy.closeLabel}>
      <form
        onSubmit={(e) => void handleSearch(e)}
        aria-busy={searching}
        className="flex gap-2 mb-2"
      >
        <div className="relative flex-1 min-w-0">
          <input
            type="text"
            value={query}
            aria-label={copy.navSearch}
            onChange={(e) => setQuery(e.target.value)}
            placeholder={copy.searchPlaceholder}
            autoFocus
            className="w-full rounded-xl pl-3.5 pr-[52px] py-2.5 text-sm outline-none"
            style={{
              background: 'var(--ailora-surface-elevated)',
              border: '1px solid var(--ailora-border-strong)',
              color: 'var(--ailora-text-primary)',
            }}
          />
          {query ? (
            <button
              type="button"
              aria-label={copy.searchClearLabel}
              onClick={() => {
                setQuery('');
                setResult(null);
                setSearchError(null);
              }}
              className="icon-btn"
              style={{ position: 'absolute', right: 6, top: '50%', translate: '0 -50%' }}
            >
              <X size={16} aria-hidden="true" className="ailora-sig sig-close" />
            </button>
          ) : null}
        </div>
        <button type="submit" disabled={searching} className="ailora-btn ailora-btn-pine shrink-0">
          {searching ? (
            <Loader2
              size={16}
              className="animate-spin motion-reduce:animate-none"
              aria-hidden="true"
            />
          ) : null}
          {copy.navSearch}
        </button>
      </form>
      {searchError ? (
        <div
          role="alert"
          className="mb-3 rounded-xl px-3 py-2 text-xs"
          style={{
            background: 'var(--ailora-surface-elevated)',
            color: 'var(--ailora-accent-danger, var(--ailora-accent-seal))',
          }}
        >
          {searchError}
        </div>
      ) : null}
      <div
        className="text-xs mb-3 flex flex-wrap items-center justify-between gap-2"
        style={{ color: 'var(--ailora-text-muted)' }}
      >
        <span>{result ? shortcutHint : copy.searchEmptyHint}</span>
        {!result ? <span className="hidden sm:inline">{shortcutHint}</span> : null}
      </div>

      {searching && !result ? (
        <div
          role="status"
          aria-busy="true"
          className="py-8 flex items-center justify-center gap-2 text-xs"
          style={{ color: 'var(--ailora-text-muted)' }}
        >
          <Loader2
            size={16}
            className="animate-spin motion-reduce:animate-none"
            aria-hidden="true"
          />
          <span>{copy.detailLoadingLabel}</span>
        </div>
      ) : null}

      {result ? (
        <div className="space-y-5">
          <section>
            <h3 className="text-xs font-medium mb-2" style={{ color: 'var(--ailora-text-muted)' }}>
              {copy.searchClaimsHeading}
            </h3>
            {result.claims.length === 0 ? (
              <p className="text-xs m-0" style={{ color: 'var(--ailora-text-muted)' }}>
                {isEn ? 'No matching memories yet.' : '没有找到相关的记忆片段'}
              </p>
            ) : (
              <ul className="space-y-2 list-none p-0 m-0">
                {result.claims.map((c) => (
                  <li
                    key={c.claim.id}
                    className="rounded-xl p-3 text-sm"
                    style={{ background: 'var(--ailora-surface-elevated)' }}
                  >
                    <div className="ailora-serif">{c.claim.text}</div>
                    {c.claim.source_quote ? (
                      <div
                        className="mt-1 text-xs pl-2.5"
                        style={{
                          color: 'var(--ailora-text-muted)',
                          borderLeft: '2px solid var(--ailora-border-strong)',
                        }}
                      >
                        “{c.claim.source_quote}”
                      </div>
                    ) : null}
                  </li>
                ))}
              </ul>
            )}
          </section>

          <section>
            <h3 className="text-xs font-medium mb-2" style={{ color: 'var(--ailora-text-muted)' }}>
              {copy.searchMessagesHeading}
            </h3>
            {result.messages.length === 0 ? (
              <p className="text-xs m-0" style={{ color: 'var(--ailora-text-muted)' }}>
                {isEn ? 'No matching messages found.' : '没有翻到匹配的对话'}
              </p>
            ) : (
              <ul className="space-y-1.5 list-none p-0 m-0">
                {result.messages.map((m) => {
                  let txt = '';
                  try {
                    txt = (JSON.parse(m.content_json) as { text?: string }).text ?? '';
                  } catch {
                    txt = m.content_json;
                  }
                  return (
                    <li key={m.id}>
                      <button
                        type="button"
                        onClick={() => {
                          onSelectThread(m.thread_id);
                          onClose();
                        }}
                        className="w-full rounded-xl p-3 text-left text-sm ailora-serif border-0 cursor-pointer"
                        style={{
                          background: 'var(--ailora-surface-elevated)',
                          color: 'var(--ailora-text-primary)',
                        }}
                      >
                        {m.thread_title ? (
                          <div
                            className="text-xs mb-1 font-sans"
                            style={{ color: 'var(--ailora-text-muted)' }}
                          >
                            {m.thread_title}
                          </div>
                        ) : null}
                        <div className="line-clamp-2">{m.snippet || txt}</div>
                      </button>
                    </li>
                  );
                })}
              </ul>
            )}
          </section>

          {libraryResults.length > 0 ? (
            <section>
              <h3
                className="text-xs font-medium mb-2"
                style={{ color: 'var(--ailora-text-muted)' }}
              >
                {copy.searchLibraryHeading}
              </h3>
              <ul className="space-y-1.5 list-none p-0 m-0">
                {libraryResults.map((item) => (
                  <li key={item.id}>
                    <button
                      type="button"
                      onClick={() => {
                        onSelectLibraryItem?.(item.id);
                        onClose();
                      }}
                      className="w-full rounded-xl p-3 text-left text-sm border-0 cursor-pointer"
                      style={{
                        background: 'var(--ailora-surface-elevated)',
                        color: 'var(--ailora-text-primary)',
                      }}
                    >
                      <div className="ailora-serif font-medium truncate">{item.title}</div>
                      <div
                        className="text-xs mt-0.5 truncate"
                        style={{ color: 'var(--ailora-text-muted)' }}
                      >
                        {[
                          localizedLibraryKind(
                            item.artifact_kind,
                            item.mime_type,
                            item.title,
                            copy,
                          ),
                          item.snippet,
                        ]
                          .filter(Boolean)
                          .join(' · ')}
                      </div>
                    </button>
                  </li>
                ))}
              </ul>
            </section>
          ) : null}

          {boardResults.length > 0 ? (
            <section>
              <h3
                className="text-xs font-medium mb-2"
                style={{ color: 'var(--ailora-text-muted)' }}
              >
                {copy.searchBoardsHeading}
              </h3>
              <ul className="space-y-1.5 list-none p-0 m-0">
                {boardResults.map((board) => (
                  <li key={board.id}>
                    <button
                      type="button"
                      onClick={() => {
                        onSelectBoard?.(board.id);
                        onClose();
                      }}
                      className="w-full rounded-xl p-3 text-left text-sm border-0 cursor-pointer"
                      style={{
                        background: 'var(--ailora-surface-elevated)',
                        color: 'var(--ailora-text-primary)',
                      }}
                    >
                      <div className="ailora-serif font-medium truncate">{board.title}</div>
                      {board.snippet ? (
                        <div
                          className="text-xs mt-0.5 line-clamp-2"
                          style={{ color: 'var(--ailora-text-muted)' }}
                        >
                          {board.snippet}
                        </div>
                      ) : null}
                    </button>
                  </li>
                ))}
              </ul>
            </section>
          ) : null}

          {goalResults.length > 0 ? (
            <section>
              <h3
                className="text-xs font-medium mb-2"
                style={{ color: 'var(--ailora-text-muted)' }}
              >
                {copy.searchGoalsHeading}
              </h3>
              <ul className="space-y-1.5 list-none p-0 m-0">
                {goalResults.map((goal) => (
                  <li key={goal.id}>
                    <button
                      type="button"
                      onClick={() => {
                        onSelectGoal?.(goal.id);
                        onClose();
                      }}
                      className="w-full rounded-xl p-3 text-left text-sm border-0 cursor-pointer"
                      style={{
                        background: 'var(--ailora-surface-elevated)',
                        color: 'var(--ailora-text-primary)',
                      }}
                    >
                      <div className="ailora-serif font-medium truncate">{goal.title}</div>
                      {goal.snippet ? (
                        <div
                          className="text-xs mt-0.5 truncate"
                          style={{ color: 'var(--ailora-text-muted)' }}
                        >
                          {goal.snippet}
                        </div>
                      ) : null}
                    </button>
                  </li>
                ))}
              </ul>
            </section>
          ) : null}

          {fileResults.length > 0 ? (
            <section>
              <h3
                className="text-xs font-medium mb-2"
                style={{ color: 'var(--ailora-text-muted)' }}
              >
                {copy.searchFilesHeading}
              </h3>
              <ul className="space-y-1.5 list-none p-0 m-0">
                {fileResults.map((file) => (
                  <li key={file.path}>
                    <button
                      type="button"
                      onClick={() => {
                        onSelectFile?.(file.path);
                        onClose();
                      }}
                      className="w-full rounded-xl p-3 text-left text-sm border-0 cursor-pointer"
                      style={{
                        background: 'var(--ailora-surface-elevated)',
                        color: 'var(--ailora-text-primary)',
                      }}
                    >
                      <div className="ailora-serif font-medium truncate">{file.name}</div>
                      <div
                        className="text-xs mt-0.5 truncate"
                        style={{ color: 'var(--ailora-text-muted)' }}
                      >
                        {file.path}
                      </div>
                    </button>
                  </li>
                ))}
              </ul>
            </section>
          ) : null}
        </div>
      ) : null}
    </ModalShell>
  );
}

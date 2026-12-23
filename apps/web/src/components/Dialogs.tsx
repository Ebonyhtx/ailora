import { useState } from 'react';
import { LoaderCircle as Loader2 } from 'lucide-react';
import { formatLocalizedError } from '../lib/errors.js';
import { type CopyBundle } from '../lib/i18n.js';
import type { LocaleCode, SearchResultPayload } from '../lib/types.js';
import { BlurFade } from './magicui/blur-fade.js';
import { PlaceholdersAndVanishInput } from './aceternity/placeholders-and-vanish-input.js';
import { useAiloraDialog } from './ui/useAiloraDialog.js';

export { FootprintDetailDialog } from './FootprintDetailDialog.js';
export { CommitmentDetailDialog } from './CommitmentDetailDialog.js';
export { RequestDetailDialog } from './RequestDetailDialog.js';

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
  onSelectWorkspaceFile,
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
  onSelectWorkspaceFile?:
    ((goalId: string, path: string, rev?: number | undefined) => void) | undefined;
  onSelectFile?: ((path: string) => void) | undefined;
}) {
  const [query, setQuery] = useState('');
  const [result, setResult] = useState<SearchResultPayload | null>(null);
  const [searching, setSearching] = useState(false);
  const [searchError, setSearchError] = useState<string | null>(null);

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
  const workspaceDocResults = result?.workspace_documents ?? [];
  const fileResults = result?.workspace_files ?? [];
  const totalResults =
    (result?.claims.length ?? 0) +
    (result?.messages.length ?? 0) +
    libraryResults.length +
    boardResults.length +
    goalResults.length +
    workspaceDocResults.length +
    fileResults.length;

  const {
    ref: searchDialogRef,
    onCancel: onSearchCancel,
    onClickBackdrop: onSearchBackdrop,
    dialogProps: searchDialogProps,
  } = useAiloraDialog(open, onClose);
  const placeholders = [
    copy.searchPlaceholder,
    copy.common.searchPlaceholderAlt1,
    copy.common.searchPlaceholderAlt2,
  ];

  return (
    <dialog
      ref={searchDialogRef}
      aria-label={copy.navSearch}
      className="ailora-dialog ailora-dialog-search-float"
      onCancel={onSearchCancel}
      onClick={onSearchBackdrop}
      {...searchDialogProps}
    >
      <div className="space-y-3" onClick={(e) => e.stopPropagation()}>
        <PlaceholdersAndVanishInput
          placeholders={placeholders}
          value={query}
          ariaLabel={copy.navSearch}
          busy={searching}
          onChange={(next) => {
            setQuery(next);
            if (!next.trim()) {
              setResult(null);
              setSearchError(null);
            }
          }}
          onSubmit={(e) => void handleSearch(e)}
        />

        {!result && !searching && !searchError && !query.trim() ? (
          <p className="text-xs px-1 m-0" style={{ color: 'var(--ailora-text-muted)' }}>
            {copy.searchEmptyHint}
          </p>
        ) : null}

        {searchError ? (
          <div
            role="alert"
            className="rounded-2xl border border-destructive/25 bg-[var(--ailora-surface-paper)] px-4 py-3 text-xs text-destructive shadow-lg"
          >
            {searchError}
          </div>
        ) : null}

        {searching && !result ? (
          <div
            role="status"
            aria-busy="true"
            className="flex items-center justify-center gap-2 rounded-2xl border border-border/70 bg-[var(--ailora-surface-paper)] py-6 text-xs text-muted-foreground shadow-lg"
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
          <BlurFade
            duration={0.22}
            className="max-h-[60dvh] space-y-5 overflow-y-auto rounded-[20px] border border-border/80 bg-[var(--ailora-surface-paper)] p-5 shadow-[0_24px_56px_-18px_rgba(0,0,0,0.22)] ailora-scroll"
          >
            {totalResults === 0 ? (
              <p
                role="status"
                className="text-xs m-0 rounded-xl px-3 py-2"
                style={{
                  background: 'var(--ailora-surface-elevated)',
                  color: 'var(--ailora-text-muted)',
                }}
              >
                {copy.searchNoResults}
              </p>
            ) : null}
            <section>
              <h3
                className="text-xs font-medium mb-2"
                style={{ color: 'var(--ailora-text-muted)' }}
              >
                {copy.searchClaimsHeading}
              </h3>
              {result.claims.length === 0 ? (
                <p className="text-xs m-0" style={{ color: 'var(--ailora-text-muted)' }}>
                  {copy.common.searchNoClaims}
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
              <h3
                className="text-xs font-medium mb-2"
                style={{ color: 'var(--ailora-text-muted)' }}
              >
                {copy.searchMessagesHeading}
              </h3>
              {result.messages.length === 0 ? (
                <p className="text-xs m-0" style={{ color: 'var(--ailora-text-muted)' }}>
                  {copy.common.searchNoMessages}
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

            <section>
              <h3
                className="text-xs font-medium mb-2"
                style={{ color: 'var(--ailora-text-muted)' }}
              >
                {copy.searchLibraryHeading}
              </h3>
              {libraryResults.length === 0 ? (
                <p className="text-xs m-0" style={{ color: 'var(--ailora-text-muted)' }}>
                  {copy.searchNoLibrary}
                </p>
              ) : (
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
                          className="text-xs mt-0.5 line-clamp-2"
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
              )}
            </section>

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

            <section>
              <h3
                className="text-xs font-medium mb-2"
                style={{ color: 'var(--ailora-text-muted)' }}
              >
                {copy.searchWorkspaceHeading}
              </h3>
              {workspaceDocResults.length === 0 ? (
                <p className="text-xs m-0" style={{ color: 'var(--ailora-text-muted)' }}>
                  {copy.searchNoWorkspace}
                </p>
              ) : (
                <ul className="space-y-1.5 list-none p-0 m-0">
                  {workspaceDocResults.map((doc) => (
                    <li key={`${doc.goal_id}:${doc.rev}:${doc.path}`}>
                      <button
                        type="button"
                        onClick={() => {
                          onSelectWorkspaceFile?.(doc.goal_id, doc.path, doc.rev);
                          onClose();
                        }}
                        className="w-full rounded-xl p-3 text-left text-sm border-0 cursor-pointer"
                        style={{
                          background: 'var(--ailora-surface-elevated)',
                          color: 'var(--ailora-text-primary)',
                        }}
                      >
                        <div
                          className="text-xs mb-1 truncate"
                          style={{ color: 'var(--ailora-text-muted)' }}
                        >
                          {doc.goal_title}
                        </div>
                        <div className="ailora-serif font-medium truncate">{doc.path}</div>
                        {doc.snippet ? (
                          <div
                            className="text-xs mt-0.5 line-clamp-2"
                            style={{ color: 'var(--ailora-text-muted)' }}
                          >
                            {doc.snippet}
                          </div>
                        ) : null}
                      </button>
                    </li>
                  ))}
                </ul>
              )}
            </section>

            <section>
              <h3
                className="text-xs font-medium mb-2"
                style={{ color: 'var(--ailora-text-muted)' }}
              >
                {copy.searchFilesHeading}
              </h3>
              {fileResults.length === 0 ? (
                <p className="text-xs m-0" style={{ color: 'var(--ailora-text-muted)' }}>
                  {copy.searchNoFiles}
                </p>
              ) : (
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
                        {file.match_kind === 'content' && file.snippet ? (
                          <div
                            className="text-xs mt-0.5 line-clamp-2"
                            style={{ color: 'var(--ailora-text-muted)' }}
                          >
                            {file.snippet}
                          </div>
                        ) : null}
                      </button>
                    </li>
                  ))}
                </ul>
              )}
            </section>
          </BlurFade>
        ) : null}
      </div>
    </dialog>
  );
}

import { useEffect, useState } from 'react';
import {
  ArrowLeft,
  Check,
  CaretRight as ChevronRight,
  CircleNotch as Loader2,
  Copy,
  FileCode as FileCode2,
  FileText,
  Folder,
  Image,
  Quotes as Quote,
} from '@phosphor-icons/react';
import { ailoraApi } from '../lib/api.js';
import { formatLocalizedError } from '../lib/errors.js';
import type { CopyBundle } from '../lib/i18n.js';
import { renderLiteraryMarkdown } from '../lib/markdown.js';
import type { ComposerContextRef, FsEntryRecord, FsFilePreview, LocaleCode } from '../lib/types.js';

function formatBytesHuman(bytes: number): string {
  if (bytes >= 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
  if (bytes >= 1024) return `${Math.max(1, Math.round(bytes / 1024))} KB`;
  return `${bytes} B`;
}

export interface DeviceFileTreeProps {
  readonly copy: CopyBundle;
  readonly locale: LocaleCode;
  readonly onCiteFile: (ref: string | ComposerContextRef) => void;
  readonly focusTarget?:
    { readonly path?: string | undefined; readonly nonce: number } | null | undefined;
}

export function DeviceFileTree({ copy, locale, onCiteFile, focusTarget }: DeviceFileTreeProps) {
  const isEn = locale === 'en-US';
  const [cwd, setCwd] = useState('/');
  const [rootLabel, setRootLabel] = useState('workspace');
  const [entries, setEntries] = useState<FsEntryRecord[]>([]);
  const [preview, setPreview] = useState<FsFilePreview | null>(null);
  const [rawCodeMode, setRawCodeMode] = useState(false);
  const [copied, setCopied] = useState(false);
  const [loading, setLoading] = useState(false);
  const [loadError, setLoadError] = useState<string | null>(null);

  const loadDir = async (dirPath: string) => {
    setLoading(true);
    setLoadError(null);
    try {
      const res = await ailoraApi.listFsTree(dirPath);
      setRootLabel(res.root_label);
      setCwd(res.path);
      setEntries(res.entries);
    } catch (err) {
      setLoadError(formatLocalizedError(err, locale));
    } finally {
      setLoading(false);
    }
  };

  useEffect(() => {
    if (!focusTarget) void loadDir('/');
  }, []);

  useEffect(() => {
    if (!focusTarget) return;
    const targetPath = focusTarget.path;
    if (!targetPath) {
      setPreview(null);
      setRawCodeMode(false);
      setCopied(false);
      setCwd('/');
      void loadDir('/');
      return;
    }
    let cancelled = false;
    const openTarget = async () => {
      const parentDir = targetPath.slice(0, targetPath.lastIndexOf('/')) || '/';
      setLoading(true);
      try {
        const res = await ailoraApi.listFsTree(parentDir);
        if (cancelled) return;
        setRootLabel(res.root_label);
        setCwd(res.path);
        setEntries(res.entries);
        const fileRes = await ailoraApi.readFsPreview(targetPath);
        if (cancelled) return;
        setPreview(fileRes);
        setRawCodeMode(false);
        setCopied(false);
      } catch {
        // Missing/deleted target: stay on the parent directory listing if loaded.
      } finally {
        if (!cancelled) setLoading(false);
      }
    };
    void openTarget();
    return () => {
      cancelled = true;
    };
  }, [focusTarget?.nonce]);

  const openEntry = async (entry: FsEntryRecord) => {
    if (entry.kind === 'dir') {
      setPreview(null);
      await loadDir(entry.path);
      return;
    }
    try {
      setLoadError(null);
      const fileRes = await ailoraApi.readFsPreview(entry.path);
      setPreview(fileRes);
      setRawCodeMode(false);
      setCopied(false);
    } catch (err) {
      setLoadError(formatLocalizedError(err, locale));
    }
  };

  const handleCopyText = async () => {
    if (!preview?.content) return;
    try {
      await navigator.clipboard.writeText(preview.content);
      setCopied(true);
      window.setTimeout(() => setCopied(false), 1600);
    } catch {
      // Ignore clipboard denials in sandboxed origins
    }
  };

  const parts = cwd === '/' ? [] : cwd.replace(/^\/+/, '').split('/');
  const isMarkdownPreview = preview?.kind === 'text' && /\.(?:md|markdown)$/i.test(preview.name);

  return (
    <div className="space-y-4">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div
          className="flex items-center gap-1 text-xs ailora-mono min-w-0 flex-wrap rounded-full px-3 py-1.5"
          style={{
            background: 'var(--ailora-surface-paper)',
            border: '1px solid var(--ailora-border-subtle)',
          }}
        >
          {parts.length > 0 ? (
            <button
              type="button"
              onClick={() =>
                void loadDir(parts.length <= 1 ? '/' : `/${parts.slice(0, -1).join('/')}`)
              }
              className="icon-btn"
              aria-label={isEn ? 'Parent folder' : '上一级'}
            >
              <ArrowLeft size={16} aria-hidden="true" />
            </button>
          ) : null}
          <button
            type="button"
            onClick={() => void loadDir('/')}
            className="rounded-lg px-2 py-0.5 border-0 bg-transparent cursor-pointer ailora-mono text-xs"
            style={{ color: 'var(--ailora-text-primary)' }}
          >
            /{rootLabel}
          </button>
          {parts.map((seg, idx) => {
            const target = `/${parts.slice(0, idx + 1).join('/')}`;
            return (
              <span key={target} className="inline-flex items-center gap-1">
                <ChevronRight
                  size={16}
                  aria-hidden="true"
                  style={{ color: 'var(--ailora-text-muted)' }}
                />
                <button
                  type="button"
                  onClick={() => void loadDir(target)}
                  className="rounded-lg px-1.5 py-0.5 border-0 bg-transparent cursor-pointer ailora-mono text-xs"
                  style={{ color: 'var(--ailora-text-secondary)' }}
                >
                  {seg}
                </button>
              </span>
            );
          })}
        </div>
      </div>

      {loadError ? (
        <div
          role="alert"
          className="rounded-xl px-3 py-2 text-xs"
          style={{
            background: 'var(--ailora-surface-paper)',
            border: '1px solid var(--ailora-border-subtle)',
            color: 'var(--ailora-accent-seal)',
          }}
        >
          {loadError}
        </div>
      ) : null}
      <div className="grid grid-cols-1 md:grid-cols-12 gap-4">
        <div
          aria-busy={loading}
          className="md:col-span-5 rounded-[20px] p-2.5 space-y-1 min-h-[42dvh] md:min-h-[58dvh] max-h-[68dvh] overflow-y-auto ailora-scroll"
          style={{
            background: 'var(--ailora-surface-paper)',
            border: '1px solid var(--ailora-border-subtle)',
          }}
        >
          {loading ? (
            <div
              className="p-4 text-xs inline-flex items-center gap-2"
              style={{ color: 'var(--ailora-text-muted)' }}
            >
              <Loader2
                size={16}
                className="animate-spin motion-reduce:animate-none"
                aria-hidden="true"
              />
              <span>{copy.fileTreeLoading}</span>
            </div>
          ) : entries.length === 0 ? (
            <div className="p-4 text-xs" style={{ color: 'var(--ailora-text-muted)' }}>
              ·
            </div>
          ) : (
            entries.map((ent) => (
              <button
                key={ent.path}
                type="button"
                onClick={() => void openEntry(ent)}
                className="w-full flex items-center justify-between gap-2 rounded-xl px-3 py-2.5 text-left text-xs border-0 cursor-pointer "
                style={{
                  background:
                    preview?.path === ent.path ? 'var(--ailora-surface-subtle)' : 'transparent',
                  color: 'var(--ailora-text-primary)',
                }}
              >
                <span className="flex items-center gap-2.5 min-w-0">
                  {ent.kind === 'dir' ? (
                    <Folder
                      size={16}
                      aria-hidden="true"
                      style={{ color: 'var(--ailora-accent-seal)' }}
                    />
                  ) : ent.mime_type.startsWith('image/') ? (
                    <Image
                      size={16}
                      aria-hidden="true"
                      style={{ color: 'var(--ailora-accent-indigo)' }}
                    />
                  ) : /\.(?:ts|tsx|js|jsx|json|css|html|py)$/i.test(ent.name) ? (
                    <FileCode2
                      size={16}
                      aria-hidden="true"
                      style={{ color: 'var(--ailora-accent-sage)' }}
                    />
                  ) : (
                    <FileText
                      size={16}
                      aria-hidden="true"
                      style={{ color: 'var(--ailora-text-secondary)' }}
                    />
                  )}
                  <span className="truncate ailora-mono">{ent.name}</span>
                </span>
                {ent.kind === 'file' ? (
                  <span
                    className="shrink-0 ailora-mono text-xs"
                    style={{ color: 'var(--ailora-text-muted)' }}
                  >
                    {formatBytesHuman(ent.size)}
                  </span>
                ) : null}
              </button>
            ))
          )}
        </div>

        <div
          className="md:col-span-7 rounded-[20px] p-5 min-h-[42dvh] md:min-h-[58dvh] max-h-[68dvh] overflow-y-auto ailora-scroll"
          style={{
            background: 'var(--ailora-surface-paper)',
            border: '1px solid var(--ailora-border-subtle)',
          }}
        >
          {preview ? (
            <div className="space-y-4">
              <div
                className="flex flex-wrap items-center justify-between gap-2 pb-3"
                style={{ borderBottom: '1px solid var(--ailora-border-subtle)' }}
              >
                <span className="ailora-mono text-xs truncate">{preview.path}</span>
                <div className="flex items-center gap-1.5">
                  {isMarkdownPreview ? (
                    <button
                      type="button"
                      onClick={() => setRawCodeMode((r) => !r)}
                      className="rounded-full px-3 py-1 text-xs border-0 cursor-pointer"
                      style={{
                        background: 'var(--ailora-surface-elevated)',
                        color: 'var(--ailora-text-secondary)',
                      }}
                    >
                      {rawCodeMode ? (isEn ? 'Reader' : '阅读') : isEn ? 'Source' : '源码'}
                    </button>
                  ) : null}
                  {preview.kind === 'text' && preview.content ? (
                    <button
                      type="button"
                      onClick={() => void handleCopyText()}
                      className="inline-flex items-center gap-1 rounded-full px-3 py-1 text-xs border-0 cursor-pointer"
                      style={{
                        background: 'var(--ailora-surface-elevated)',
                        color: 'var(--ailora-text-primary)',
                      }}
                    >
                      {copied ? (
                        <Check
                          size={16}
                          aria-hidden="true"
                          style={{ color: 'var(--ailora-accent-sage)' }}
                        />
                      ) : (
                        <Copy size={16} aria-hidden="true" className="ailora-sig sig-copy" />
                      )}
                      <span>{copied ? (isEn ? 'Copied' : '已复制') : isEn ? 'Copy' : '复制'}</span>
                    </button>
                  ) : null}
                  <button
                    type="button"
                    onClick={() =>
                      onCiteFile({
                        id: `file:${preview.path}`,
                        kind: 'file',
                        title: preview.name,
                        subtitle: preview.path,
                        path: preview.path,
                        ...(preview.kind === 'text' && preview.content
                          ? { content: preview.content.slice(0, 8000) }
                          : {}),
                      })
                    }
                    className="inline-flex items-center gap-1 rounded-full px-3 py-1 text-xs border-0 cursor-pointer"
                    style={{
                      background: 'var(--ailora-surface-subtle)',
                      color: 'var(--ailora-text-primary)',
                    }}
                  >
                    <Quote size={16} aria-hidden="true" />
                    <span>{copy.citeToChat}</span>
                  </button>
                </div>
              </div>

              {preview.kind === 'media' &&
              preview.mime_type.startsWith('image/') &&
              preview.raw_url ? (
                <div className="collection-stage p-3">
                  <img
                    src={preview.raw_url}
                    alt={preview.name}
                    width={800}
                    height={600}
                    loading="lazy"
                    decoding="async"
                    className="w-auto h-auto max-w-full rounded-xl"
                  />
                </div>
              ) : preview.kind === 'media' &&
                preview.mime_type.startsWith('video/') &&
                preview.raw_url ? (
                <div className="collection-stage p-2">
                  <video
                    src={preview.raw_url}
                    controls
                    preload="metadata"
                    className="block mx-auto max-w-full max-h-[58dvh] rounded-xl"
                  />
                </div>
              ) : isMarkdownPreview && !rawCodeMode ? (
                <div className="ailora-serif text-[15.5px] leading-[1.8]">
                  {renderLiteraryMarkdown(preview.content ?? '')}
                </div>
              ) : preview.kind === 'text' ? (
                <pre className="ailora-md-pre whitespace-pre-wrap">{preview.content ?? ''}</pre>
              ) : (
                <div className="text-xs" style={{ color: 'var(--ailora-text-muted)' }}>
                  {formatBytesHuman(preview.size)}
                </div>
              )}
            </div>
          ) : (
            <div
              className="h-full flex items-center justify-center text-xs ailora-serif"
              style={{ color: 'var(--ailora-text-muted)' }}
            >
              {isEn ? 'Select a file to preview' : '点选左侧文件以预览'}
            </div>
          )}
        </div>
      </div>
    </div>
  );
}

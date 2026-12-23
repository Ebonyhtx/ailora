import { useEffect, useState } from 'react';
import { CornerUpRight, Image, LoaderCircle as Loader2 } from 'lucide-react';
import {
  AnimatedCheck as Check,
  AnimatedCopy as Copy,
  AnimatedFileCog as FileCode2,
  AnimatedFileText as FileText,
} from './motion/icons/index.js';
import { Button } from './ui/button.js';
import { CodeBlock } from './ui/code-block.js';
import {
  Breadcrumb,
  BreadcrumbItem,
  BreadcrumbLink,
  BreadcrumbList,
  BreadcrumbPage,
  BreadcrumbSeparator,
} from './ui/breadcrumb.js';
import { File as TreeFile, Folder as TreeFolder, Tree } from './magicui/file-tree.js';
import { InteractiveHoverButton } from './magicui/interactive-hover-button.js';
import { PaperShimmer } from './PaperShimmer.js';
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
  const [cwd, setCwd] = useState('/');
  const [rootLabel, setRootLabel] = useState('workspace');
  const [entriesByDir, setEntriesByDir] = useState<Record<string, FsEntryRecord[]>>({});
  const [expandedDirs, setExpandedDirs] = useState<Record<string, boolean>>({ '/': true });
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
      setEntriesByDir((prev) => ({ ...prev, [res.path]: res.entries }));
      setExpandedDirs((prev) => ({ ...prev, [res.path]: true }));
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
        setEntriesByDir((prev) => ({ ...prev, [res.path]: res.entries }));
        setExpandedDirs((prev) => ({ ...prev, [res.path]: true }));
        const fileRes = await ailoraApi.readFsPreview(targetPath);
        if (cancelled) return;
        setPreview(fileRes);
        setRawCodeMode(false);
        setCopied(false);
      } catch {
        // Missing/deleted target: stay on parent directory listing if loaded.
      } finally {
        if (!cancelled) setLoading(false);
      }
    };
    void openTarget();
    return () => {
      cancelled = true;
    };
  }, [focusTarget?.nonce]);

  const toggleFolder = async (dirPath: string) => {
    const currentlyOpen = Boolean(expandedDirs[dirPath]);
    if (currentlyOpen) {
      setExpandedDirs((prev) => ({ ...prev, [dirPath]: false }));
      return;
    }
    if (!entriesByDir[dirPath]) {
      await loadDir(dirPath);
    } else {
      setCwd(dirPath);
      setExpandedDirs((prev) => ({ ...prev, [dirPath]: true }));
    }
  };

  const openFile = async (entry: FsEntryRecord) => {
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
      // Ignore clipboard denials
    }
  };

  const renderDirNodes = (dirPath: string) => {
    const items = entriesByDir[dirPath] ?? [];
    if (items.length === 0) {
      return <div className="px-2.5 py-1.5 text-xs text-[color:var(--ailora-text-muted)]">·</div>;
    }
    return items.map((ent) => {
      if (ent.kind === 'dir') {
        const open = Boolean(expandedDirs[ent.path]);
        return (
          <TreeFolder
            key={ent.path}
            value={ent.path}
            element={ent.name}
            isExpanded={open}
            onToggle={() => void toggleFolder(ent.path)}
          >
            {open && entriesByDir[ent.path] ? renderDirNodes(ent.path) : null}
          </TreeFolder>
        );
      }
      const fileIcon = ent.mime_type.startsWith('image/') ? (
        <Image
          size={15}
          className="shrink-0 text-[color:var(--ailora-text-secondary)]"
          aria-hidden="true"
        />
      ) : /\.(?:ts|tsx|js|jsx|json|css|html|py)$/i.test(ent.name) ? (
        <FileCode2
          size={15}
          className="shrink-0 text-[color:var(--ailora-text-secondary)]"
          aria-hidden="true"
        />
      ) : (
        <FileText
          size={15}
          className="shrink-0 text-[color:var(--ailora-text-secondary)]"
          aria-hidden="true"
        />
      );
      return (
        <TreeFile
          key={ent.path}
          value={ent.path}
          fileIcon={fileIcon}
          onClick={() => void openFile(ent)}
          meta={
            <span className="shrink-0 ailora-mono text-[11px] text-[color:var(--ailora-text-muted)] tabular-nums">
              {formatBytesHuman(ent.size)}
            </span>
          }
        >
          {ent.name}
        </TreeFile>
      );
    });
  };

  const parts = cwd === '/' ? [] : cwd.replace(/^\/+/, '').split('/');
  const isMarkdownPreview = preview?.kind === 'text' && /\.(?:md|markdown)$/i.test(preview.name);
  const currentEntries = entriesByDir['/'] ?? entriesByDir[cwd] ?? [];

  return (
    <div className="space-y-3.5">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="rounded-full border border-[color:var(--ailora-border-subtle)] bg-[var(--ailora-surface-paper)] px-3 py-1">
          <Breadcrumb>
            <BreadcrumbList className="ailora-mono text-xs">
              <BreadcrumbItem>
                {parts.length === 0 ? (
                  <BreadcrumbPage>/{rootLabel}</BreadcrumbPage>
                ) : (
                  <BreadcrumbLink onClick={() => void loadDir('/')}>/{rootLabel}</BreadcrumbLink>
                )}
              </BreadcrumbItem>
              {parts.map((seg, idx) => {
                const target = `/${parts.slice(0, idx + 1).join('/')}`;
                const isLast = idx === parts.length - 1;
                return (
                  <span key={target} className="inline-flex items-center gap-1">
                    <BreadcrumbSeparator />
                    <BreadcrumbItem>
                      {isLast ? (
                        <BreadcrumbPage>{seg}</BreadcrumbPage>
                      ) : (
                        <BreadcrumbLink onClick={() => void loadDir(target)}>{seg}</BreadcrumbLink>
                      )}
                    </BreadcrumbItem>
                  </span>
                );
              })}
            </BreadcrumbList>
          </Breadcrumb>
        </div>
      </div>

      {loadError ? (
        <div
          role="alert"
          className="rounded-xl px-3 py-2 text-xs border border-[color:var(--ailora-border-subtle)] bg-[var(--ailora-surface-paper)] text-[color:var(--ailora-accent-danger)]"
        >
          {loadError}
        </div>
      ) : null}

      <div className="grid grid-cols-1 md:grid-cols-12 gap-4">
        <div
          aria-busy={loading}
          className="md:col-span-5 rounded-[20px] p-2.5 min-h-[42dvh] md:min-h-[58dvh] max-h-[68dvh] overflow-y-auto ailora-scroll border border-[color:var(--ailora-border-subtle)] bg-[var(--ailora-surface-paper)]"
        >
          {loading && currentEntries.length === 0 ? (
            <div className="p-4 text-xs inline-flex items-center gap-2 text-[color:var(--ailora-text-muted)]">
              <Loader2
                size={16}
                className="animate-spin motion-reduce:animate-none"
                aria-hidden="true"
              />
              <span>{copy.fileTreeLoading}</span>
            </div>
          ) : (
            <Tree selectedId={preview?.path}>{renderDirNodes(entriesByDir['/'] ? '/' : cwd)}</Tree>
          )}
        </div>

        <div className="md:col-span-7 rounded-[20px] p-5 min-h-[42dvh] md:min-h-[58dvh] max-h-[68dvh] overflow-y-auto ailora-scroll border border-[color:var(--ailora-border-subtle)] bg-[var(--ailora-surface-paper)]">
          {preview ? (
            <div className="space-y-4">
              <div className="flex flex-wrap items-center justify-between gap-2 pb-3 border-b border-[color:var(--ailora-border-subtle)]">
                <span className="ailora-mono text-xs truncate text-[color:var(--ailora-text-secondary)]">
                  {preview.path}
                </span>
                <div className="flex flex-wrap items-center gap-1.5">
                  {isMarkdownPreview ? (
                    <Button
                      type="button"
                      variant="outline"
                      size="sm"
                      onClick={() => setRawCodeMode((r) => !r)}
                      className="h-[34px] min-h-[34px] rounded-full px-3 text-xs"
                    >
                      {rawCodeMode ? copy.collection.readerTab : copy.collection.sourceTab}
                    </Button>
                  ) : null}
                  {preview.kind === 'text' && preview.content ? (
                    <Button
                      type="button"
                      variant="outline"
                      size="sm"
                      onClick={() => void handleCopyText()}
                      className="h-[34px] min-h-[34px] rounded-full px-3 text-xs"
                    >
                      {copied ? (
                        <Check size={14} aria-hidden="true" />
                      ) : (
                        <Copy size={14} aria-hidden="true" />
                      )}
                      <span>{copied ? copy.collection.copied : copy.collection.copyBtn}</span>
                    </Button>
                  ) : null}
                  <InteractiveHoverButton
                    icon={<CornerUpRight size={14} aria-hidden="true" />}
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
                  >
                    {copy.citeToChat}
                  </InteractiveHoverButton>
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
                <CodeBlock
                  code={preview.content ?? ' '}
                  language={preview.name.split('.').pop()?.toUpperCase() || 'TXT'}
                  lineCountLabel={`${(preview.content ?? '').split('\n').length} ${copy.collection.linesUnit}`}
                  copyLabel={copy.collection.copyCodeAria}
                  copiedLabel={copy.collection.copiedCodeAria}
                />
              ) : (
                <div className="text-xs text-[color:var(--ailora-text-muted)]">
                  {formatBytesHuman(preview.size)}
                </div>
              )}
            </div>
          ) : (
            <div className="ailora-empty-surface h-full flex flex-col items-center justify-center gap-3 py-8 text-xs ailora-serif text-[color:var(--ailora-text-muted)]">
              <PaperShimmer variant="empty" />
              <img
                src="/assets/editorial/empty-device.webp"
                alt=""
                width={208}
                height={208}
                loading="lazy"
                decoding="async"
                aria-hidden="true"
                className="ailora-ink-cutout w-[184px] sm:w-[208px] h-auto"
              />
              <span>{copy.collection.selectFileToPreview}</span>
            </div>
          )}
        </div>
      </div>
    </div>
  );
}

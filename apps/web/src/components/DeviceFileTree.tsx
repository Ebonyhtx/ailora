import { useEffect, useState } from 'react';
import { ArrowLeft, ChevronRight, FileText, Folder, Image, Quote } from 'lucide-react';
import { ailoraApi } from '../lib/api.js';
import type { CopyBundle } from '../lib/i18n.js';
import type { FsEntryRecord, FsFilePreview } from '../lib/types.js';

function formatBytesHuman(bytes: number): string {
  if (bytes >= 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
  if (bytes >= 1024) return `${Math.max(1, Math.round(bytes / 1024))} KB`;
  return `${bytes} B`;
}

export interface DeviceFileTreeProps {
  readonly copy: CopyBundle;
  readonly onCiteFile: (text: string) => void;
}

export function DeviceFileTree({ copy, onCiteFile }: DeviceFileTreeProps) {
  const [cwd, setCwd] = useState('/');
  const [rootLabel, setRootLabel] = useState('ailora-device');
  const [entries, setEntries] = useState<FsEntryRecord[]>([]);
  const [preview, setPreview] = useState<FsFilePreview | null>(null);
  const [loading, setLoading] = useState(false);

  const loadDir = async (dirPath: string) => {
    setLoading(true);
    try {
      const res = await ailoraApi.listFsTree(dirPath);
      setRootLabel(res.root_label);
      setCwd(res.path);
      setEntries(res.entries);
    } finally {
      setLoading(false);
    }
  };

  useEffect(() => {
    void loadDir('/');
  }, []);

  const openEntry = async (entry: FsEntryRecord) => {
    if (entry.kind === 'dir') {
      setPreview(null);
      await loadDir(entry.path);
      return;
    }
    const fileRes = await ailoraApi.readFsPreview(entry.path);
    setPreview(fileRes);
  };

  const parts = cwd === '/' ? [] : cwd.replace(/^\/+/, '').split('/');

  return (
    <div className="space-y-4">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex items-center gap-1.5 text-xs ailora-mono min-w-0 flex-wrap">
          {parts.length > 0 ? (
            <button
              type="button"
              onClick={() =>
                void loadDir(parts.length <= 1 ? '/' : `/${parts.slice(0, -1).join('/')}`)
              }
              className="icon-btn min-w-[34px] min-h-[34px]"
              aria-label={copy.backLabel === 'Back' ? 'Parent folder' : '上一级'}
            >
              <ArrowLeft size={15} aria-hidden="true" />
            </button>
          ) : null}
          <button
            type="button"
            onClick={() => void loadDir('/')}
            className="rounded-lg px-2 py-1 border-0 bg-transparent cursor-pointer ailora-mono text-xs"
            style={{ color: 'var(--ailora-text-primary)' }}
          >
            /{rootLabel}
          </button>
          {parts.map((seg, idx) => {
            const target = `/${parts.slice(0, idx + 1).join('/')}`;
            return (
              <span key={target} className="inline-flex items-center gap-1">
                <ChevronRight size={12} aria-hidden="true" />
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

      <div className="grid grid-cols-1 md:grid-cols-12 gap-4">
        <div
          className="md:col-span-5 rounded-2xl p-2 space-y-1 min-h-[58dvh] max-h-[68dvh] overflow-y-auto ailora-scroll"
          style={{
            background: 'var(--ailora-surface-paper)',
            border: '1px solid var(--ailora-border-subtle)',
          }}
        >
          {loading ? (
            <div className="p-4 text-xs" style={{ color: 'var(--ailora-text-muted)' }}>
              …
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
                className="w-full flex items-center justify-between gap-2 rounded-xl px-3 py-2 text-left text-xs border-0 cursor-pointer"
                style={{
                  background:
                    preview?.path === ent.path ? 'var(--ailora-surface-subtle)' : 'transparent',
                  color: 'var(--ailora-text-primary)',
                }}
              >
                <span className="flex items-center gap-2 min-w-0">
                  {ent.kind === 'dir' ? (
                    <Folder
                      size={14}
                      aria-hidden="true"
                      style={{ color: 'var(--ailora-accent-seal)' }}
                    />
                  ) : ent.mime_type.startsWith('image/') ? (
                    <Image size={14} aria-hidden="true" />
                  ) : (
                    <FileText size={14} aria-hidden="true" />
                  )}
                  <span className="truncate ailora-mono">{ent.name}</span>
                </span>
                {ent.kind === 'file' ? (
                  <span
                    className="shrink-0 ailora-mono text-[11px]"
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
          className="md:col-span-7 rounded-2xl p-4 min-h-[58dvh] max-h-[68dvh] overflow-y-auto ailora-scroll"
          style={{
            background: 'var(--ailora-surface-paper)',
            border: '1px solid var(--ailora-border-subtle)',
          }}
        >
          {preview ? (
            <div className="space-y-3">
              <div className="flex items-center justify-between gap-2">
                <span className="ailora-mono text-xs truncate">{preview.path}</span>
                <button
                  type="button"
                  onClick={() => onCiteFile(`> 设备文件 \`${preview.path}\`：\n`)}
                  className="inline-flex items-center gap-1 rounded-full px-3 py-1 text-xs border-0 cursor-pointer"
                  style={{
                    background: 'var(--ailora-surface-subtle)',
                    color: 'var(--ailora-text-primary)',
                  }}
                >
                  <Quote size={12} aria-hidden="true" />
                  <span>{copy.citeToChat}</span>
                </button>
              </div>

              {preview.kind === 'media' &&
              preview.mime_type.startsWith('image/') &&
              preview.raw_url ? (
                <img src={preview.raw_url} alt={preview.name} className="max-w-full rounded-xl" />
              ) : preview.kind === 'media' &&
                preview.mime_type.startsWith('video/') &&
                preview.raw_url ? (
                <video src={preview.raw_url} controls className="w-full rounded-xl" />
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
              {copy.backLabel === 'Back' ? 'Select a file to preview' : '点选左侧文件以预览'}
            </div>
          )}
        </div>
      </div>
    </div>
  );
}

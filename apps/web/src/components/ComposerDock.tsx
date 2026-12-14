import { useEffect, useMemo, useState } from 'react';
import type { KeyboardEvent, RefObject } from 'react';
import {
  AlignLeft,
  ArrowUp,
  Clock,
  Eye,
  FileText,
  Film,
  FolderOpen,
  LayoutGrid,
  Link2,
  Maximize2,
  Mic,
  MicOff,
  Minimize2,
  Plus,
  Target,
  X,
} from 'lucide-react';
import type { CopyBundle } from '../lib/i18n.js';
import type {
  ComposerContextRef,
  ComposerContextRefKind,
  LocaleCode,
  MessageAttachmentRef,
} from '../lib/types.js';

export interface ComposerDockProps {
  readonly composerRef: RefObject<HTMLTextAreaElement | null>;
  readonly uploadInputRef: RefObject<HTMLInputElement | null>;
  readonly copy: CopyBundle;
  readonly locale: LocaleCode;
  readonly value: string;
  readonly stagedRefs: readonly ComposerContextRef[];
  readonly stagedAttachments: readonly MessageAttachmentRef[];
  readonly transientNote: string | null;
  readonly transientAction?:
    | {
        readonly label: string;
        readonly onAction: () => void;
      }
    | null
    | undefined;
  readonly recording: boolean;
  readonly onChangeText: (next: string) => void;
  readonly onTypingChange: (typing: boolean) => void;
  readonly onRemoveRef: (id: string) => void;
  readonly onUnwrapSnippetRef: (ref: ComposerContextRef) => void;
  readonly onAddSnippetRef: (pastedText: string) => void;
  readonly onAddLinkRef: (url: string) => void;
  readonly onStageFiles: (files: FileList | readonly File[]) => void;
  readonly onRemoveAttachment: (libraryItemId: string) => void;
  readonly onToggleVoice: () => void;
  readonly onSend: () => void;
  readonly onKeyDown: (e: KeyboardEvent<HTMLTextAreaElement>) => void;
}

const URL_IN_INPUT_RE = /https?:\/\/[^\s<>"'`\u3000-\u303F\uFF00-\uFFEF\u4e00-\u9fff]+/gi;

function extractInlineUrls(text: string): string[] {
  const matches = text.match(URL_IN_INPUT_RE);
  if (!matches) return [];
  const seen = new Set<string>();
  const out: string[] = [];
  for (const raw of matches) {
    const cleaned = raw.replace(/[.,;:!?)'"\]`）］】》」』、，。；：！？]+$/, '');
    if (cleaned.length <= 'https://'.length || seen.has(cleaned)) continue;
    seen.add(cleaned);
    out.push(cleaned);
    if (out.length >= 4) break;
  }
  return out;
}

function formatCompactSize(bytes: number | undefined): string {
  if (bytes === undefined || !Number.isFinite(bytes)) return '';
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

function renderRefIcon(kind: ComposerContextRefKind) {
  switch (kind) {
    case 'board':
      return <LayoutGrid size={13} aria-hidden="true" />;
    case 'goal':
      return <Target size={13} aria-hidden="true" />;
    case 'commitment':
      return <Clock size={13} aria-hidden="true" />;
    case 'file':
      return <FolderOpen size={13} aria-hidden="true" />;
    case 'link':
      return <Link2 size={13} aria-hidden="true" />;
    case 'snippet':
      return <AlignLeft size={13} aria-hidden="true" />;
    case 'library':
    default:
      return <FileText size={13} aria-hidden="true" />;
  }
}

function labelForRefKind(kind: ComposerContextRefKind, copy: CopyBundle): string {
  switch (kind) {
    case 'board':
      return copy.composerRefBoard;
    case 'goal':
      return copy.composerRefGoal;
    case 'commitment':
      return copy.composerRefCommitment;
    case 'file':
    case 'library':
      return copy.composerRefFile;
    case 'link':
      return copy.composerRefLink;
    case 'snippet':
    default:
      return copy.composerRefSnippet;
  }
}

function isLongPasteText(text: string): boolean {
  if (text.length >= 600) return true;
  const lineCount = text.split(/\r?\n/).length;
  return lineCount >= 10;
}

export function ComposerDock({
  composerRef,
  uploadInputRef,
  copy,
  locale,
  value,
  stagedRefs,
  stagedAttachments,
  transientNote,
  transientAction,
  recording,
  onChangeText,
  onTypingChange,
  onRemoveRef,
  onUnwrapSnippetRef,
  onAddSnippetRef,
  onAddLinkRef,
  onStageFiles,
  onRemoveAttachment,
  onToggleVoice,
  onSend,
  onKeyDown,
}: ComposerDockProps) {
  const isEn = locale === 'en-US';
  const [expanded, setExpanded] = useState(false);
  const [previewRefId, setPreviewRefId] = useState<string | null>(null);

  const detectedUrls = useMemo(() => extractInlineUrls(value), [value]);
  const lineBreaks = useMemo(() => (value.match(/\n/g) ?? []).length, [value]);
  const showExpandToggle = expanded || value.length >= 90 || lineBreaks >= 2;
  const canSend = Boolean(value.trim() || stagedAttachments.length > 0 || stagedRefs.length > 0);

  useEffect(() => {
    const el = composerRef.current;
    if (!el) return;
    if (expanded) {
      el.style.height = 'auto';
      el.style.height = `${Math.min(440, Math.max(200, el.scrollHeight))}px`;
      return;
    }
    el.style.height = 'auto';
    el.style.height = `${Math.min(220, Math.max(40, el.scrollHeight))}px`;
  }, [composerRef, expanded, value]);

  const previewRef = previewRefId ? (stagedRefs.find((r) => r.id === previewRefId) ?? null) : null;

  return (
    <div className="composer-dock">
      {transientNote ? (
        <div
          role="status"
          className="mb-2 mx-auto w-fit max-w-[92%] inline-flex items-center gap-2 rounded-full px-3.5 py-1 text-xs"
          style={{
            background: 'var(--ailora-surface-elevated)',
            border: '1px solid var(--ailora-border-subtle)',
            color: 'var(--ailora-text-secondary)',
          }}
        >
          <span>{transientNote}</span>
          {transientAction ? (
            <button
              type="button"
              onClick={transientAction.onAction}
              className="rounded-full px-2 py-0.5 text-[11px] font-medium border-0 cursor-pointer"
              style={{
                background: 'var(--ailora-accent-seal)',
                color: 'var(--ailora-accent-seal-ink)',
              }}
            >
              {transientAction.label}
            </button>
          ) : null}
        </div>
      ) : null}

      {previewRef && previewRef.content ? (
        <div
          className="mb-2 rounded-2xl p-3 text-xs ailora-scroll max-h-[160px] overflow-y-auto"
          style={{
            background: 'var(--ailora-surface-paper)',
            border: '1px solid var(--ailora-border-strong)',
            color: 'var(--ailora-text-secondary)',
          }}
        >
          <div className="flex items-center justify-between gap-2 mb-1.5">
            <span className="font-medium" style={{ color: 'var(--ailora-text-primary)' }}>
              {previewRef.title}
            </span>
            <div className="flex items-center gap-1.5">
              {previewRef.kind === 'snippet' ? (
                <button
                  type="button"
                  onClick={() => {
                    onUnwrapSnippetRef(previewRef);
                    setPreviewRefId(null);
                  }}
                  className="rounded-full px-2.5 py-0.5 text-[11px] border cursor-pointer"
                  style={{
                    background: 'var(--ailora-surface-elevated)',
                    borderColor: 'var(--ailora-border-subtle)',
                    color: 'var(--ailora-text-primary)',
                  }}
                >
                  {copy.composerUnwrapSnippet}
                </button>
              ) : null}
              <button
                type="button"
                aria-label={copy.closeLabel}
                onClick={() => setPreviewRefId(null)}
                className="icon-btn min-w-[26px] min-h-[26px]"
              >
                <X size={12} aria-hidden="true" />
              </button>
            </div>
          </div>
          <pre className="whitespace-pre-wrap break-words font-sans m-0 leading-relaxed">
            {previewRef.content.slice(0, 1500)}
            {previewRef.content.length > 1500 ? '…' : ''}
          </pre>
        </div>
      ) : null}

      {stagedRefs.length > 0 || stagedAttachments.length > 0 || detectedUrls.length > 0 ? (
        <div className="composer-refs-strip px-1">
          {stagedRefs.map((ref) => (
            <div key={ref.id} data-ref-kind={ref.kind} className="composer-ref-chip">
              <span className="shrink-0 opacity-75" style={{ color: 'var(--ailora-accent-seal)' }}>
                {renderRefIcon(ref.kind)}
              </span>
              <span
                className="shrink-0 rounded px-1 py-0.5 text-[10px] font-medium"
                style={{
                  background: 'var(--ailora-surface-subtle)',
                  color: 'var(--ailora-text-secondary)',
                }}
              >
                {labelForRefKind(ref.kind, copy)}
              </span>
              <span className="truncate font-medium min-w-0">{ref.title}</span>
              {ref.subtitle ? (
                <span
                  className="truncate max-w-[110px] text-[11px]"
                  style={{ color: 'var(--ailora-text-muted)' }}
                >
                  {ref.subtitle}
                </span>
              ) : null}
              {ref.content ? (
                <button
                  type="button"
                  aria-label={isEn ? `Preview ${ref.title}` : `查看 ${ref.title}`}
                  onClick={() => setPreviewRefId((cur) => (cur === ref.id ? null : ref.id))}
                  className="border-0 bg-transparent p-1 cursor-pointer flex items-center opacity-70 hover:opacity-100"
                  style={{ color: 'var(--ailora-text-secondary)' }}
                >
                  <Eye size={12} aria-hidden="true" />
                </button>
              ) : null}
              <button
                type="button"
                aria-label={`${copy.composerRemoveRef} ${ref.title}`}
                onClick={() => {
                  if (previewRefId === ref.id) setPreviewRefId(null);
                  onRemoveRef(ref.id);
                }}
                className="border-0 bg-transparent p-1 cursor-pointer flex items-center opacity-70 hover:opacity-100"
                style={{ color: 'var(--ailora-text-muted)' }}
              >
                <X size={12} aria-hidden="true" />
              </button>
            </div>
          ))}

          {stagedAttachments.map((att) => {
            const isImg = att.mime_type.startsWith('image/');
            const isVid = att.mime_type.startsWith('video/');
            const sizeLabel = formatCompactSize(att.bytes);
            return (
              <div key={att.library_item_id} className="composer-ref-chip">
                {isImg ? (
                  <img
                    src={`/api/library/${encodeURIComponent(att.library_item_id)}/raw`}
                    alt={att.title}
                    className="h-7 w-7 rounded-md object-cover shrink-0"
                  />
                ) : isVid ? (
                  <Film size={14} aria-hidden="true" className="shrink-0 opacity-80" />
                ) : (
                  <FileText size={14} aria-hidden="true" className="shrink-0 opacity-80" />
                )}
                <div className="min-w-0 leading-tight">
                  <div className="truncate max-w-[140px] font-medium">{att.title}</div>
                  {sizeLabel ? (
                    <div className="text-[10px]" style={{ color: 'var(--ailora-text-muted)' }}>
                      {sizeLabel}
                    </div>
                  ) : null}
                </div>
                <button
                  type="button"
                  aria-label={`${copy.closeLabel} ${att.title}`}
                  onClick={() => onRemoveAttachment(att.library_item_id)}
                  className="border-0 bg-transparent p-1 cursor-pointer flex items-center opacity-70 hover:opacity-100"
                  style={{ color: 'var(--ailora-text-muted)' }}
                >
                  <X size={12} aria-hidden="true" />
                </button>
              </div>
            );
          })}

          {detectedUrls.map((url) => {
            let host = url;
            try {
              const parsed = new URL(url);
              host = parsed.hostname.replace(/^www\./i, '');
            } catch {
              // keep raw string
            }
            return (
              <div
                key={url}
                className="composer-ref-chip"
                style={{ color: 'var(--ailora-text-secondary)' }}
              >
                <Link2
                  size={12}
                  aria-hidden="true"
                  className="shrink-0"
                  style={{ color: 'var(--ailora-accent-seal)' }}
                />
                <a
                  href={url}
                  target="_blank"
                  rel="noopener noreferrer"
                  className="truncate max-w-[180px] no-underline"
                  style={{ color: 'var(--ailora-text-secondary)' }}
                >
                  {host}
                </a>
                <button
                  type="button"
                  aria-label={isEn ? `Pin ${host} as a reference` : `将 ${host} 存为引用`}
                  onClick={() => onAddLinkRef(url)}
                  className="border-0 bg-transparent p-1 cursor-pointer flex items-center opacity-70 hover:opacity-100"
                  style={{ color: 'var(--ailora-text-secondary)' }}
                >
                  <Plus size={12} aria-hidden="true" />
                </button>
              </div>
            );
          })}
        </div>
      ) : null}

      <div className="composer-pill">
        <div className="flex w-full items-end gap-1">
          <input
            ref={uploadInputRef}
            type="file"
            multiple
            className="hidden"
            onChange={(e) => {
              const files = e.target.files;
              if (files && files.length > 0) void onStageFiles(files);
              e.target.value = '';
            }}
          />
          <button
            type="button"
            className="icon-btn shrink-0"
            data-tooltip={copy.composerAttachChat}
            aria-label={copy.composerAttachChat}
            onClick={() => uploadInputRef.current?.click()}
          >
            <Plus size={18} aria-hidden="true" />
          </button>

          <textarea
            id="ailoraComposer"
            ref={composerRef}
            rows={1}
            value={value}
            data-expanded={expanded ? 'true' : 'false'}
            onChange={(e) => {
              const nextVal = e.target.value;
              onChangeText(nextVal);
              onTypingChange(nextVal.trim().length > 0);
            }}
            onPaste={(e) => {
              const files = e.clipboardData?.files;
              if (files && files.length > 0) {
                e.preventDefault();
                void onStageFiles(files);
                return;
              }
              const pasted = e.clipboardData?.getData('text/plain') ?? '';
              if (pasted && isLongPasteText(pasted)) {
                e.preventDefault();
                onAddSnippetRef(pasted);
              }
            }}
            onKeyDown={onKeyDown}
            placeholder={copy.composerPlaceholder}
            className="composer-textarea"
          />

          {showExpandToggle ? (
            <button
              type="button"
              className="icon-btn shrink-0"
              data-tooltip={expanded ? copy.composerCollapse : copy.composerExpand}
              aria-label={expanded ? copy.composerCollapse : copy.composerExpand}
              aria-pressed={expanded}
              onClick={() => setExpanded((v) => !v)}
            >
              {expanded ? (
                <Minimize2 size={15} aria-hidden="true" />
              ) : (
                <Maximize2 size={15} aria-hidden="true" />
              )}
            </button>
          ) : null}

          <button
            type="button"
            className={`icon-btn shrink-0 ${recording ? 'is-active' : ''}`}
            data-tooltip={copy.composerVoice}
            aria-label={copy.composerVoice}
            aria-pressed={recording}
            onClick={onToggleVoice}
          >
            {recording ? (
              <MicOff size={17} aria-hidden="true" style={{ color: 'var(--ailora-accent-seal)' }} />
            ) : (
              <Mic size={17} aria-hidden="true" />
            )}
          </button>

          <button
            type="button"
            className="icon-btn shrink-0"
            data-tooltip={copy.composerSend}
            aria-label={copy.composerSend}
            disabled={!canSend}
            onClick={onSend}
            style={{
              background: canSend ? 'var(--ailora-accent-seal)' : 'transparent',
              color: canSend ? 'var(--ailora-accent-seal-ink)' : 'var(--ailora-text-muted)',
            }}
          >
            <ArrowUp size={17} aria-hidden="true" />
          </button>
        </div>
      </div>
    </div>
  );
}

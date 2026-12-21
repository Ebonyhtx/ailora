import { useEffect, useMemo, useRef, useState } from 'react';
import type { KeyboardEvent, RefObject } from 'react';
import type { PresenceState, ProgressState } from '@ailora/protocol';
import {
  AlignLeft,
  Clock,
  FileText,
  FilmStrip as Film,
  FolderOpen,
  SquaresFour as LayoutGrid,
  LinkSimple as Link2,
  CornersOut as Maximize2,
  Stop,
  CornersIn as Minimize2,
  Target,
} from '@phosphor-icons/react';
import { Tooltip } from './ui/Tooltip.js';
import { useAiloraDialog } from './ui/useAiloraDialog.js';
import { SoundRibbon, resolveRibbonState } from './motion/SoundRibbon.js';
import {
  AnimatedArrowUp,
  AnimatedMicrophone,
  AnimatedPlus,
  AnimatedX,
} from './motion/icons/index.js';
import { useMagnetic } from '../lib/use-magnetic.js';
import type { CopyBundle } from '../lib/i18n.js';
import type {
  ComposerContextRef,
  ComposerContextRefKind,
  LocaleCode,
  MessageAttachmentRef,
  MessageQuote,
} from '../lib/types.js';

export interface ComposerDockProps {
  readonly composerRef: RefObject<HTMLTextAreaElement | null>;
  readonly uploadInputRef: RefObject<HTMLInputElement | null>;
  readonly copy: CopyBundle;
  readonly locale?: LocaleCode | undefined;
  readonly value: string;
  readonly stagedRefs: readonly ComposerContextRef[];
  readonly stagedAttachments: readonly MessageAttachmentRef[];
  readonly replyQuote?: MessageQuote | null | undefined;
  readonly transientNote: string | null;
  readonly transientAction?:
    | {
        readonly label: string;
        readonly onAction: () => void;
      }
    | null
    | undefined;
  readonly recording: boolean;
  readonly presence?: PresenceState | undefined;
  readonly progress?: ProgressState | undefined;
  readonly onChangeText: (next: string) => void;
  readonly onTypingChange: (typing: boolean) => void;
  readonly onRemoveRef: (id: string) => void;
  readonly onUpdateSnippetRef: (id: string, content: string) => void;
  readonly onAddSnippetRef: (pastedText: string) => void;
  readonly onClearReplyQuote: () => void;
  readonly onStageFiles: (files: FileList | readonly File[]) => void;
  readonly onRemoveAttachment: (libraryItemId: string) => void;
  readonly onToggleVoice: () => void;
  readonly onSend: () => void;
  readonly onKeyDown: (e: KeyboardEvent<HTMLTextAreaElement>) => void;
}

function renderRefIcon(kind: ComposerContextRefKind) {
  switch (kind) {
    case 'board':
      return <LayoutGrid size={16} weight="duotone" aria-hidden="true" />;
    case 'goal':
      return <Target size={16} weight="duotone" aria-hidden="true" />;
    case 'commitment':
      return <Clock size={16} weight="duotone" aria-hidden="true" />;
    case 'file':
      return <FolderOpen size={16} weight="duotone" aria-hidden="true" />;
    case 'link':
      return <Link2 size={16} weight="duotone" aria-hidden="true" />;
    case 'snippet':
      return <AlignLeft size={16} weight="duotone" aria-hidden="true" />;
    case 'library':
    default:
      return <FileText size={16} weight="duotone" aria-hidden="true" />;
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
  value,
  stagedRefs,
  stagedAttachments,
  replyQuote,
  transientNote,
  transientAction,
  recording,
  presence,
  progress,
  onChangeText,
  onTypingChange,
  onRemoveRef,
  onUpdateSnippetRef,
  onAddSnippetRef,
  onClearReplyQuote,
  onStageFiles,
  onRemoveAttachment,
  onToggleVoice,
  onSend,
  onKeyDown,
}: ComposerDockProps) {
  const [expanded, setExpanded] = useState(false);
  const [editingRefId, setEditingRefId] = useState<string | null>(null);
  const [editingText, setEditingText] = useState('');
  const [imagePreview, setImagePreview] = useState<{ url: string; title: string } | null>(null);
  const [refPreview, setRefPreview] = useState<ComposerContextRef | null>(null);
  const {
    ref: previewDialogRef,
    onCancel: onPreviewCancel,
    onClickBackdrop: onPreviewBackdrop,
    dialogProps: previewDialogProps,
  } = useAiloraDialog(Boolean(imagePreview || refPreview), () => {
    setImagePreview(null);
    setRefPreview(null);
  });
  const dockRef = useRef<HTMLDivElement | null>(null);

  const lineBreaks = useMemo(() => (value.match(/\n/g) ?? []).length, [value]);
  const showExpandToggle = expanded || value.length >= 90 || lineBreaks >= 2;
  const canSend = Boolean(value.trim() || stagedAttachments.length > 0 || stagedRefs.length > 0);
  const ribbonState = resolveRibbonState({ recording, presence, progress });
  const sendMagnet = useMagnetic<HTMLButtonElement>();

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

  useEffect(() => {
    const el = dockRef.current;
    if (!el) return;
    const publishHeight = () => {
      const height = Math.round(el.getBoundingClientRect().height);
      document.documentElement.style.setProperty('--ailora-composer-height', `${height}px`);
    };
    publishHeight();
    const observer =
      typeof ResizeObserver === 'function' ? new ResizeObserver(publishHeight) : null;
    observer?.observe(el);
    window.addEventListener('resize', publishHeight);
    return () => {
      observer?.disconnect();
      window.removeEventListener('resize', publishHeight);
      document.documentElement.style.removeProperty('--ailora-composer-height');
    };
  }, []);

  const handleTokenClick = (ref: ComposerContextRef) => {
    if (ref.kind === 'snippet') {
      setEditingRefId(ref.id);
      setEditingText(ref.content ?? '');
      return;
    }
    if (ref.content) {
      setRefPreview(ref);
      return;
    }
    if (ref.url) {
      window.open(ref.url, '_blank', 'noopener,noreferrer');
    }
  };

  const handleComposerKeyDown = (e: KeyboardEvent<HTMLTextAreaElement>) => {
    if (
      e.key === 'Backspace' &&
      value.length === 0 &&
      !editingRefId &&
      (stagedRefs.length > 0 || stagedAttachments.length > 0)
    ) {
      e.preventDefault();
      const lastRef = stagedRefs.at(-1);
      if (lastRef) {
        onRemoveRef(lastRef.id);
      } else {
        const lastAttachment = stagedAttachments.at(-1);
        if (lastAttachment) onRemoveAttachment(lastAttachment.library_item_id);
      }
      return;
    }
    onKeyDown(e);
  };

  const snippetPreview = (ref: ComposerContextRef): string => {
    const source = (ref.content ?? ref.title).replace(/\s+/g, ' ').trim();
    return source.length > 56 ? `${source.slice(0, 56)}…` : source;
  };

  return (
    <div ref={dockRef} className="composer-dock">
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
              className="rounded-full px-2 py-0.5 text-xs font-medium border-0 cursor-pointer"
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

      <div className="composer-pill">
        {replyQuote ? (
          <div className="composer-quote">
            <span className="composer-quote-label">
              {replyQuote.role === 'user' ? copy.composerReplyToMe : copy.composerReplyToAilora}
            </span>
            <span className="composer-quote-text">{replyQuote.excerpt}</span>
            <button
              type="button"
              aria-label={copy.composerClearReply}
              onClick={onClearReplyQuote}
              className="composer-quote-close"
            >
              <AnimatedX size={16} weight="duotone" />
            </button>
          </div>
        ) : null}

        {stagedRefs.length > 0 || stagedAttachments.length > 0 ? (
          <div className="composer-tokens">
            {stagedRefs.map((ref) => (
              <div
                key={ref.id}
                data-ref-kind={ref.kind}
                data-editing={editingRefId === ref.id ? 'true' : undefined}
                className="composer-token"
              >
                <button
                  type="button"
                  className="composer-token-main"
                  onClick={() => handleTokenClick(ref)}
                  aria-label={ref.kind === 'snippet' ? copy.composerTokenEdit : ref.title}
                >
                  {ref.kind === 'snippet' ? (
                    <span className="composer-token-quote" aria-hidden="true">
                      “
                    </span>
                  ) : (
                    <span
                      className="composer-token-icon"
                      style={{ color: 'var(--ailora-accent-seal)' }}
                    >
                      {renderRefIcon(ref.kind)}
                    </span>
                  )}
                  <span className="composer-token-text">
                    {ref.kind === 'snippet' ? snippetPreview(ref) : ref.title}
                  </span>
                </button>
                <button
                  type="button"
                  aria-label={`${copy.composerRemoveRef} ${ref.title}`}
                  onClick={() => {
                    if (editingRefId === ref.id) setEditingRefId(null);
                    onRemoveRef(ref.id);
                  }}
                  className="composer-token-remove"
                >
                  <AnimatedX size={16} weight="duotone" />
                </button>
              </div>
            ))}

            {stagedAttachments.map((att) => {
              const isImg = att.mime_type.startsWith('image/');
              const isVid = att.mime_type.startsWith('video/');
              return (
                <div key={att.library_item_id} className="composer-token">
                  {isImg ? (
                    <button
                      type="button"
                      className="composer-token-thumb"
                      aria-label={copy.common.viewAttachmentTemplate.replace('{title}', att.title)}
                      onClick={() =>
                        setImagePreview({
                          url: `/api/library/${encodeURIComponent(att.library_item_id)}/raw`,
                          title: att.title,
                        })
                      }
                    >
                      <img
                        src={`/api/library/${encodeURIComponent(att.library_item_id)}/raw`}
                        alt={att.title}
                        width={26}
                        height={26}
                        loading="lazy"
                        decoding="async"
                      />
                    </button>
                  ) : (
                    <span className="composer-token-icon">
                      {isVid ? (
                        <Film size={16} aria-hidden="true" />
                      ) : (
                        <FileText size={16} weight="duotone" aria-hidden="true" />
                      )}
                    </span>
                  )}
                  <span className="composer-token-text">{att.title}</span>
                  <button
                    type="button"
                    aria-label={`${copy.composerRemoveAttachment} ${att.title}`}
                    onClick={() => onRemoveAttachment(att.library_item_id)}
                    className="composer-token-remove"
                  >
                    <AnimatedX size={16} weight="duotone" />
                  </button>
                </div>
              );
            })}
          </div>
        ) : null}

        {editingRefId ? (
          <div className="composer-token-editor">
            <textarea
              value={editingText}
              onChange={(e) => setEditingText(e.target.value)}
              rows={3}
              className="composer-token-editor-field"
              aria-label={copy.composerTokenEdit}
            />
            <div className="composer-token-editor-actions">
              <button
                type="button"
                className="composer-token-editor-done"
                onClick={() => {
                  if (editingText.trim()) {
                    onUpdateSnippetRef(editingRefId, editingText);
                  } else {
                    onRemoveRef(editingRefId);
                  }
                  setEditingRefId(null);
                }}
              >
                {copy.composerTokenDone}
              </button>
              <button
                type="button"
                className="composer-token-editor-cancel"
                onClick={() => setEditingRefId(null)}
              >
                {copy.composerTokenCancel}
              </button>
            </div>
          </div>
        ) : null}

        <div className="flex w-full items-end gap-1">
          <input
            ref={uploadInputRef}
            type="file"
            multiple
            aria-label={copy.composerAttachChat}
            className="hidden"
            onChange={(e) => {
              const files = e.target.files;
              if (files && files.length > 0) void onStageFiles(files);
              e.target.value = '';
            }}
          />
          <Tooltip label={copy.composerAttachChat}>
            <button
              type="button"
              className="icon-btn shrink-0"

              aria-label={copy.composerAttachChat}
              onClick={() => uploadInputRef.current?.click()}
            >
              <AnimatedPlus size={20} weight="duotone" />
            </button>
          </Tooltip>

          <textarea
            id="ailoraComposer"
            ref={composerRef}
            rows={1}
            aria-label={copy.composerInputLabel}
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
            onKeyDown={handleComposerKeyDown}
            placeholder={copy.composerPlaceholder}
            className="composer-textarea"
          />

          {showExpandToggle ? (
            <Tooltip label={expanded ? copy.composerCollapse : copy.composerExpand}>
              <button
                type="button"
                className="icon-btn shrink-0"

                aria-label={expanded ? copy.composerCollapse : copy.composerExpand}
                aria-pressed={expanded}
                onClick={() => setExpanded((v) => !v)}
              >
                {expanded ? (
                  <Minimize2 size={16} weight="duotone" aria-hidden="true" />
                ) : (
                  <Maximize2 size={16} weight="duotone" aria-hidden="true" />
                )}
              </button>
            </Tooltip>
          ) : null}

          <Tooltip label={copy.composerVoice}>
            <button
              type="button"
              className={`icon-btn shrink-0 ${recording ? 'is-active' : ''}`}
              data-recording={recording ? 'true' : 'false'}
              aria-label={copy.composerVoice}
              aria-pressed={recording}
              onClick={onToggleVoice}
            >
              {recording ? (
                <Stop
                  size={16}
                  weight="fill"
                  aria-hidden="true"
                  style={{ color: 'var(--ailora-accent-seal)' }}
                />
              ) : (
                <AnimatedMicrophone
                  size={20}
                  weight="duotone"
                  recording={presence === 'listening'}
                />
              )}
            </button>
          </Tooltip>

          <Tooltip label={copy.composerSend}>
            <button
              type="button"
              className="icon-btn icon-btn-seal composer-send-btn shrink-0"
              aria-label={copy.composerSend}
              disabled={!canSend}
              onClick={onSend}
              onPointerMove={sendMagnet.onPointerMove}
              onPointerLeave={sendMagnet.onPointerLeave}
            >
              <span className="composer-send-magnet">
                <AnimatedArrowUp size={20} weight="fill" />
              </span>
            </button>
          </Tooltip>
        </div>
        <div
          className="composer-ribbon-slot"
          data-active={ribbonState !== 'idle' ? 'true' : 'false'}
          aria-hidden="true"
        >
          <SoundRibbon state={ribbonState} variant="dock" />
        </div>
      </div>

      <dialog
        ref={previewDialogRef}
        className="composer-preview-dialog"
        aria-label={imagePreview?.title ?? refPreview?.title ?? copy.composerPreviewLabel}
        onClose={() => {
          setImagePreview(null);
          setRefPreview(null);
        }}
        onCancel={onPreviewCancel}
        onClick={onPreviewBackdrop}
        {...previewDialogProps}
      >
        <div className="composer-preview-sheet" onClick={(e) => e.stopPropagation()}>
          <div className="composer-preview-head">
            <span className="composer-preview-title">
              {imagePreview?.title ?? refPreview?.title ?? ''}
            </span>
            <button
              type="button"
              aria-label={copy.closeLabel}
              className="composer-token-remove"
              onClick={() => {
                setImagePreview(null);
                setRefPreview(null);
              }}
            >
              <AnimatedX size={16} weight="duotone" />
            </button>
          </div>
          {imagePreview ? (
            <img
              src={imagePreview.url}
              alt={imagePreview.title}
              width={720}
              height={540}
              loading="lazy"
              decoding="async"
              className="composer-preview-image w-auto h-auto"
            />
          ) : null}
          {refPreview ? (
            <pre className="composer-preview-text">{refPreview.content?.slice(0, 6000) ?? ''}</pre>
          ) : null}
        </div>
      </dialog>
    </div>
  );
}

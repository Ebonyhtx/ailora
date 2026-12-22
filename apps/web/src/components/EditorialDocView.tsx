import { useEffect, useRef, useState } from 'react';
import { Bold, Heading1, Heading2, Heading3, Italic, ListOrdered } from 'lucide-react';
import {
  AnimatedCheck as Check,
  AnimatedAlignLeft as List,
  AnimatedX as X,
} from './motion/icons/index.js';
import type { CopyBundle } from '../lib/i18n.js';
import { renderLiteraryMarkdown } from '../lib/markdown.js';
import { useAiloraDialog } from './ui/useAiloraDialog.js';
import type { IdentityDocRecord } from '../lib/types.js';

export interface EditorialDocViewProps {
  readonly open: boolean;
  readonly docKey: IdentityDocRecord['doc_key'] | null;
  readonly doc: IdentityDocRecord | null;
  readonly copy: CopyBundle;
  readonly onClose: () => void;
  readonly onSave: (docKey: IdentityDocRecord['doc_key'], contentMd: string) => Promise<void>;
  readonly onUndo?: ((docKey: IdentityDocRecord['doc_key']) => Promise<void>) | undefined;
}

export function EditorialDocView({
  open,
  docKey,
  doc,
  copy,
  onClose,
  onSave,
  onUndo,
}: EditorialDocViewProps) {
  const {
    ref: dialogRef,
    onCancel: onDialogCancel,
    onClickBackdrop,
    dialogProps,
  } = useAiloraDialog(open, onClose);
  const textareaRef = useRef<HTMLTextAreaElement | null>(null);
  const [draft, setDraft] = useState(() => doc?.content_md ?? '');
  const [saving, setSaving] = useState(false);
  const [savedNotice, setSavedNotice] = useState(false);
  const [canUndo, setCanUndo] = useState(false);
  const [editing, setEditing] = useState(false);

  useEffect(() => {
    if (doc) {
      setDraft(doc.content_md);
      setEditing(false);
      setSavedNotice(false);
      setCanUndo(false);
    }
  }, [doc?.doc_key, doc?.content_md]);

  if (!docKey) return null;

  const applyFormat = (before: string, after = '', linePrefix = false) => {
    setEditing(true);
    window.setTimeout(() => {
      const ta = textareaRef.current;
      if (!ta) return;
      const start = ta.selectionStart;
      const end = ta.selectionEnd;
      const val = ta.value;
      if (linePrefix) {
        const lineStart = val.lastIndexOf('\n', start - 1) + 1;
        const nextVal = `${val.slice(0, lineStart)}${before}${val.slice(lineStart)}`;
        setDraft(nextVal);
        ta.focus();
        ta.setSelectionRange(start + before.length, end + before.length);
      } else {
        const selected = val.slice(start, end) || copy.footprint.editorSelectionPlaceholder;
        const nextVal = `${val.slice(0, start)}${before}${selected}${after}${val.slice(end)}`;
        setDraft(nextVal);
        ta.focus();
        ta.setSelectionRange(start + before.length, start + before.length + selected.length);
      }
    }, 10);
  };

  const handleSave = async () => {
    if (!draft.trim()) return;
    setSaving(true);
    try {
      await onSave(docKey, draft);
      setSavedNotice(true);
      setCanUndo(Boolean(onUndo));
      setEditing(false);
    } finally {
      setSaving(false);
    }
  };

  return (
    <dialog
      ref={dialogRef}
      aria-label={copy.docTitles[docKey]}
      className="ailora-dialog ailora-dialog-wide"
      onCancel={onDialogCancel}
      onClick={onClickBackdrop}
      {...dialogProps}
    >
      <div className="flex flex-col min-h-[340px] max-h-[84dvh]">
        {/* Serene document bar with formatting buttons shown only in edit mode */}
        <header
          className="flex items-center justify-between gap-2 px-5 py-3"
          style={{ borderBottom: '1px solid var(--ailora-border-subtle)' }}
        >
          <span className="ailora-serif text-base font-medium">{copy.docTitles[docKey]}</span>

          {editing ? (
            <div className="hidden sm:flex items-center gap-0.5">
              <button
                type="button"
                className="icon-btn"
                aria-label={copy.formatBold}
                onClick={() => applyFormat('**', '**')}
              >
                <Bold size={16} aria-hidden="true" />
              </button>
              <button
                type="button"
                className="icon-btn"
                aria-label={copy.formatItalic}
                onClick={() => applyFormat('_', '_')}
              >
                <Italic size={16} aria-hidden="true" />
              </button>
              <button
                type="button"
                className="icon-btn"
                aria-label={copy.formatHeading1}
                onClick={() => applyFormat('# ', '', true)}
              >
                <Heading1 size={16} aria-hidden="true" />
              </button>
              <button
                type="button"
                className="icon-btn"
                aria-label={copy.formatHeading2}
                onClick={() => applyFormat('## ', '', true)}
              >
                <Heading2 size={16} aria-hidden="true" />
              </button>
              <button
                type="button"
                className="icon-btn"
                aria-label={copy.formatHeading3}
                onClick={() => applyFormat('### ', '', true)}
              >
                <Heading3 size={16} aria-hidden="true" />
              </button>
              <button
                type="button"
                className="icon-btn"
                aria-label={copy.formatBulletList}
                onClick={() => applyFormat('- ', '', true)}
              >
                <List size={16} aria-hidden="true" />
              </button>
              <button
                type="button"
                className="icon-btn"
                aria-label={copy.formatNumberedList}
                onClick={() => applyFormat('1. ', '', true)}
              >
                <ListOrdered size={16} aria-hidden="true" />
              </button>
            </div>
          ) : null}

          <div className="flex items-center gap-2">
            {editing || draft !== (doc?.content_md ?? '') ? (
              <>
                <button
                  type="button"
                  onClick={() => {
                    setDraft(doc?.content_md ?? '');
                    setEditing(false);
                  }}
                  className="rounded-full px-3 py-1.5 text-xs border-0 cursor-pointer"
                  style={{
                    background: 'var(--ailora-surface-subtle)',
                    color: 'var(--ailora-text-secondary)',
                  }}
                >
                  {copy.cancelAction}
                </button>
                <button
                  type="button"
                  disabled={saving}
                  onClick={() => void handleSave()}
                  className="ailora-btn ailora-btn-pine ailora-btn-sm rounded-full"
                >
                  {saving ? copy.docSaving : copy.docSaveBtn}
                </button>
              </>
            ) : savedNotice ? (
              <span className="inline-flex items-center gap-1.5 text-xs">
                <span
                  className="inline-flex items-center gap-1"
                  style={{ color: 'var(--ailora-accent-sage)' }}
                >
                  <Check size={16} aria-hidden="true" />
                  {copy.docSaved}
                </span>
                {canUndo && onUndo ? (
                  <button
                    type="button"
                    onClick={async () => {
                      await onUndo(docKey);
                      setSavedNotice(false);
                      setCanUndo(false);
                    }}
                    className="rounded-full px-2 py-1 text-xs border-0 cursor-pointer"
                    style={{
                      background: 'var(--ailora-surface-subtle)',
                      color: 'var(--ailora-text-primary)',
                    }}
                  >
                    {copy.docUndo}
                  </button>
                ) : null}
              </span>
            ) : (
              <button
                type="button"
                onClick={() => setEditing(true)}
                className="rounded-full px-3 py-1.5 text-xs border-0 cursor-pointer"
                style={{
                  background: 'var(--ailora-surface-subtle)',
                  color: 'var(--ailora-text-primary)',
                }}
              >
                {copy.editAction}
              </button>
            )}
            <button
              type="button"
              aria-label={copy.closeLabel}
              onClick={onClose}
              className="icon-btn"
            >
              <X size={18} aria-hidden="true" className="ailora-sig sig-close" />
            </button>
          </div>
        </header>

        {/* Centered calm manuscript column */}
        <div className="flex-1 min-h-0 overflow-y-auto px-6 py-8 ailora-scroll">
          <div className="mx-auto max-w-[620px]">
            <blockquote className="editorial-callout">{copy.docNotes[docKey]}</blockquote>

            {editing ? (
              <textarea
                ref={textareaRef}
                aria-label={copy.docTitles[docKey]}
                value={draft}
                onChange={(e) => setDraft(e.target.value)}
                rows={16}
                className="w-full rounded-2xl p-4 ailora-serif text-[15.5px] leading-[1.82] resize-none outline-none"
                style={{
                  background: 'var(--ailora-surface-elevated)',
                  border: '1px solid var(--ailora-border-strong)',
                  color: 'var(--ailora-text-primary)',
                }}
              />
            ) : (
              <div
                onClick={() => setEditing(true)}
                title={copy.docTitles[docKey]}
                className="ailora-serif text-[16px] leading-[1.82] cursor-text"
              >
                {renderLiteraryMarkdown(draft)}
              </div>
            )}
          </div>
        </div>
      </div>
    </dialog>
  );
}

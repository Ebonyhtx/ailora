import { useEffect, useMemo, useRef, useState } from 'react';
import {
  Bold,
  Code as Code2,
  Heading1,
  Heading2,
  Italic,
  Music,
  Quote,
  ZoomIn,
  ZoomOut,
} from 'lucide-react';
import type { CopyBundle } from '../../lib/i18n.js';
import { renderLiteraryMarkdown } from '../../lib/markdown.js';
import type {
  ComposerContextRef,
  LibraryItemRecord,
  OfficePreviewPayload,
} from '../../lib/types.js';
import { CollectionOfficePreview } from '../CollectionOfficePreview.js';
import {
  formatDisplayTitle,
  formatSeconds,
  resolveCodeBadge,
  type LibraryItemKind,
} from '../collection-helpers.js';
import {
  AnimatedAlignLeft as List,
  AnimatedPause as Pause,
  AnimatedPlay as Play,
} from '../motion/icons/index.js';
import { CodeBlock } from '../ui/code-block.js';

export interface CollectionDocumentReaderProps {
  readonly activeItem: LibraryItemRecord;
  readonly activeItemKind: LibraryItemKind | null;
  readonly copy: CopyBundle;
  readonly rawText: string;
  readonly editingDoc: boolean;
  readonly splitPreview: boolean;
  readonly splitPreviewRef: React.RefObject<HTMLDivElement | null>;
  readonly officePreview: OfficePreviewPayload | null;
  readonly officePreviewLoading: boolean;
  readonly activeSheetIdx: number;
  readonly onActiveSheetIdxChange: (idx: number) => void;
  readonly onChangeRawText: (next: string) => void;
  readonly onSetEditingDoc: (editing: boolean) => void;
  readonly onSaveDoc: () => void;
  readonly onCiteToChat: (seed: string | ComposerContextRef) => void;
}

export function CollectionDocumentReader({
  activeItem,
  activeItemKind,
  copy,
  rawText,
  editingDoc,
  splitPreview,
  splitPreviewRef,
  officePreview,
  officePreviewLoading,
  activeSheetIdx,
  onActiveSheetIdxChange,
  onChangeRawText,
  onSetEditingDoc,
  onSaveDoc,
  onCiteToChat,
}: CollectionDocumentReaderProps) {
  const docTextareaRef = useRef<HTMLTextAreaElement | null>(null);
  const codeReaderRef = useRef<HTMLDivElement | null>(null);

  // Image annotation & zoom state
  const imgContainerRef = useRef<HTMLDivElement | null>(null);
  const dragStartRef = useRef<{ x: number; y: number } | null>(null);
  const [imageZoom, setImageZoom] = useState<number>(1);
  const [regionBox, setRegionBox] = useState<{
    x: number;
    y: number;
    w: number;
    h: number;
  } | null>(null);

  // Video segment mark & playback loop state
  const videoRef = useRef<HTMLVideoElement | null>(null);
  const [videoStartSec, setVideoStartSec] = useState<number>(0);
  const [videoEndSec, setVideoEndSec] = useState<number>(15);
  const [playingClipRange, setPlayingClipRange] = useState(false);

  useEffect(() => {
    setRegionBox(null);
    setImageZoom(1);
    setVideoStartSec(0);
    setVideoEndSec(15);
    setPlayingClipRange(false);
  }, [activeItem.id]);

  const docCharCount = useMemo(() => rawText.replace(/\s/g, '').length, [rawText]);
  const docLineCount = useMemo(() => (rawText ? rawText.split(/\r\n|\r|\n/).length : 1), [rawText]);

  useEffect(() => {
    const el = codeReaderRef.current;
    if (!el) return;
    const update = () => {
      el.dataset['overflow'] = el.scrollWidth > el.clientWidth + 1 ? 'true' : 'false';
    };
    update();
    const resizeObserver = typeof ResizeObserver === 'function' ? new ResizeObserver(update) : null;
    resizeObserver?.observe(el);
    for (const child of Array.from(el.children)) resizeObserver?.observe(child);
    window.addEventListener('resize', update);
    return () => {
      resizeObserver?.disconnect();
      window.removeEventListener('resize', update);
    };
  }, [activeItem.id, activeItemKind, editingDoc, rawText]);

  const applyDocFormat = (before: string, after = '', linePrefix = false) => {
    onSetEditingDoc(true);
    window.setTimeout(() => {
      const ta = docTextareaRef.current;
      if (!ta) return;
      const start = ta.selectionStart;
      const end = ta.selectionEnd;
      const val = ta.value;
      if (linePrefix) {
        const lineStart = val.lastIndexOf('\n', start - 1) + 1;
        const nextVal = `${val.slice(0, lineStart)}${before}${val.slice(lineStart)}`;
        onChangeRawText(nextVal);
        ta.focus();
        ta.setSelectionRange(start + before.length, end + before.length);
      } else {
        const selected = val.slice(start, end) || copy.collection.formatPlaceholder;
        const nextVal = `${val.slice(0, start)}${before}${selected}${after}${val.slice(end)}`;
        onChangeRawText(nextVal);
        ta.focus();
        ta.setSelectionRange(start + before.length, start + before.length + selected.length);
      }
    }, 10);
  };

  if (activeItemKind === 'html') {
    /* Single-file HTML Source Viewer & Editor (Preview renders in full-bleed Immersive App Stage) */
    return editingDoc ? (
      <div className="collection-doc-sheet rounded-card overflow-hidden">
        <textarea
          ref={docTextareaRef}
          aria-label={copy.fieldEditorLabel}
          value={rawText}
          spellCheck={false}
          onChange={(e) => onChangeRawText(e.target.value)}
          onKeyDown={(e) => {
            if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === 's') {
              e.preventDefault();
              onSaveDoc();
            }
          }}
          rows={14}
          className="collection-editor-textarea w-full p-5 border-0 bg-transparent ailora-mono text-xs leading-[1.65] resize-none outline-none"
          style={{
            color: 'var(--ailora-text-primary)',
          }}
        />
      </div>
    ) : (
      <CodeBlock
        code={rawText || ' '}
        language={
          activeItem.title.split('.').pop()?.toUpperCase() ||
          activeItem.mime_type.split('/').pop()?.toUpperCase() ||
          'TXT'
        }
        lineCountLabel={`${(rawText || '').split('\n').length} ${copy.collection.linesUnit}`}
        copyLabel={copy.collection.copyCodeAria}
        copiedLabel={copy.collection.copiedCodeAria}
      />
    );
  }

  if (activeItemKind === 'image') {
    /* Museum Gallery Image Stage + Zoom + Region Box Selection */
    return (
      <div className="space-y-3">
        <div className="collection-stage relative overflow-auto p-2 sm:p-3 min-h-0 max-h-[calc(100dvh-168px)] flex items-center justify-center">
          <div
            ref={imgContainerRef}
            className="relative inline-block select-none overflow-hidden rounded-2xl cursor-crosshair transition-transform duration-[var(--ailora-motion-fast)]"
            style={{
              transform: `scale(${imageZoom})`,
              transformOrigin: 'center center',
            }}
            onPointerDown={(e) => {
              const rect = imgContainerRef.current?.getBoundingClientRect();
              if (!rect || rect.width === 0 || rect.height === 0) return;
              const x = Math.min(100, Math.max(0, ((e.clientX - rect.left) / rect.width) * 100));
              const y = Math.min(100, Math.max(0, ((e.clientY - rect.top) / rect.height) * 100));
              dragStartRef.current = { x, y };
              setRegionBox({ x, y, w: 0, h: 0 });
            }}
            onPointerMove={(e) => {
              if (!dragStartRef.current) return;
              const rect = imgContainerRef.current?.getBoundingClientRect();
              if (!rect || rect.width === 0 || rect.height === 0) return;
              const cx = Math.min(100, Math.max(0, ((e.clientX - rect.left) / rect.width) * 100));
              const cy = Math.min(100, Math.max(0, ((e.clientY - rect.top) / rect.height) * 100));
              const sx = dragStartRef.current.x;
              const sy = dragStartRef.current.y;
              setRegionBox({
                x: Math.min(sx, cx),
                y: Math.min(sy, cy),
                w: Math.abs(cx - sx),
                h: Math.abs(cy - sy),
              });
            }}
            onPointerUp={() => {
              dragStartRef.current = null;
            }}
          >
            <img
              src={`/api/library/${encodeURIComponent(activeItem.id)}/raw`}
              alt={activeItem.title}
              width={1200}
              height={900}
              draggable={false}
              loading="lazy"
              decoding="async"
              className="block max-w-full max-h-[calc(100dvh-186px)] w-auto h-auto rounded-2xl"
            />
            {regionBox && regionBox.w > 1 && regionBox.h > 1 ? (
              <div
                className="absolute pointer-events-none rounded-lg"
                style={{
                  left: `${regionBox.x}%`,
                  top: `${regionBox.y}%`,
                  width: `${regionBox.w}%`,
                  height: `${regionBox.h}%`,
                  border: '2px dashed var(--ailora-accent-seal)',
                  background: 'rgba(196, 90, 59, 0.12)',
                }}
              />
            ) : null}
          </div>
        </div>

        <div
          className="flex flex-wrap items-center justify-between gap-2.5 rounded-2xl px-3.5 py-2.5 text-xs"
          style={{
            background: 'var(--ailora-surface-paper)',
            border: '1px solid var(--ailora-border-subtle)',
          }}
        >
          <div className="inline-flex items-center gap-1">
            <button
              type="button"
              aria-label={copy.collection.zoomOut}
              onClick={() => setImageZoom((z) => Math.max(0.75, Number((z - 0.25).toFixed(2))))}
              className="icon-btn"
            >
              <ZoomOut size={16} aria-hidden="true" />
            </button>
            <button
              type="button"
              onClick={() => setImageZoom(1)}
              className="rounded-full px-2.5 py-1 border-0 bg-transparent cursor-pointer tabular-nums text-xs"
              style={{ color: 'var(--ailora-text-secondary)' }}
            >
              {imageZoom === 1 ? copy.collection.zoomFit : `${Math.round(imageZoom * 100)}%`}
            </button>
            <button
              type="button"
              aria-label={copy.collection.zoomIn}
              onClick={() => setImageZoom((z) => Math.min(2, Number((z + 0.25).toFixed(2))))}
              className="icon-btn"
            >
              <ZoomIn size={16} aria-hidden="true" />
            </button>
          </div>

          {regionBox && regionBox.w > 1 ? (
            <div className="flex flex-wrap items-center gap-2">
              <button
                type="button"
                onClick={() => setRegionBox(null)}
                className="rounded-full px-3 py-1.5 text-xs border-0 cursor-pointer"
                style={{
                  background: 'var(--ailora-surface-elevated)',
                  color: 'var(--ailora-text-secondary)',
                }}
              >
                {copy.collection.clearBoxBtn}
              </button>
              <button
                type="button"
                onClick={() =>
                  onCiteToChat({
                    id: `lib-crop:${activeItem.id}:${Math.round(regionBox.x)}-${Math.round(regionBox.y)}`,
                    kind: 'library',
                    title: formatDisplayTitle(activeItem.title, copy, activeItem.mime_type),
                    subtitle: `${Math.round(regionBox.x)}%,${Math.round(regionBox.y)}% – ${Math.round(regionBox.x + regionBox.w)}%,${Math.round(regionBox.y + regionBox.h)}%`,
                    library_item_id: activeItem.id,
                    content: copy.collection.citeImageRegionContent(
                      activeItem.title,
                      Math.round(regionBox.x),
                      Math.round(regionBox.y),
                      Math.round(regionBox.x + regionBox.w),
                      Math.round(regionBox.y + regionBox.h),
                    ),
                  })
                }
                className="ailora-btn ailora-btn-seal ailora-btn-sm rounded-full"
              >
                {copy.collection.citeImageRegionBtn}
              </button>
            </div>
          ) : (
            <span style={{ color: 'var(--ailora-text-muted)' }}>
              {copy.collection.imageRegionHint}
            </span>
          )}
        </div>
      </div>
    );
  }

  if (activeItemKind === 'video') {
    /* Editorial Gallery Video Stage + Unified Clip Segment Dock */
    return (
      <div className="space-y-3">
        <div className="collection-stage p-2 sm:p-3 overflow-hidden">
          <video
            ref={videoRef}
            src={`/api/library/${encodeURIComponent(activeItem.id)}/raw`}
            preload="metadata"
            controls
            onLoadedMetadata={(e) => {
              const dur = Math.ceil(e.currentTarget.duration || 0);
              if (dur > 0 && videoEndSec > dur) {
                setVideoEndSec(Math.max(1, dur));
              }
            }}
            onTimeUpdate={(e) => {
              if (playingClipRange && e.currentTarget.currentTime >= videoEndSec) {
                e.currentTarget.pause();
                setPlayingClipRange(false);
              }
            }}
            onPause={() => setPlayingClipRange(false)}
            className="block mx-auto max-w-full max-h-[58dvh] rounded-2xl"
            style={{ background: 'var(--ailora-surface-paper)' }}
          />
        </div>

        <div
          className="flex flex-wrap items-center justify-between gap-2.5 rounded-2xl px-3.5 py-2.5 text-xs"
          style={{
            background: 'var(--ailora-surface-paper)',
            border: '1px solid var(--ailora-border-subtle)',
          }}
        >
          <div className="inline-flex flex-wrap items-center gap-1.5">
            <button
              type="button"
              onClick={() => {
                const t = videoRef.current?.currentTime ?? 0;
                setVideoStartSec(Math.floor(t));
                if (videoEndSec <= t) setVideoEndSec(Math.ceil(t + 4));
              }}
              className="rounded-full px-3 py-1.5 cursor-pointer tabular-nums "
              style={{
                background: 'var(--ailora-surface-elevated)',
                border: '1px solid var(--ailora-border-subtle)',
                color: 'var(--ailora-text-primary)',
              }}
            >
              {copy.collection.clipStartLabel} · {formatSeconds(videoStartSec)}
            </button>
            <button
              type="button"
              onClick={() => {
                const t = videoRef.current?.currentTime ?? 0;
                setVideoEndSec(Math.max(videoStartSec + 1, Math.ceil(t)));
              }}
              className="rounded-full px-3 py-1.5 cursor-pointer tabular-nums "
              style={{
                background: 'var(--ailora-surface-elevated)',
                border: '1px solid var(--ailora-border-subtle)',
                color: 'var(--ailora-text-primary)',
              }}
            >
              {copy.collection.clipEndLabel} · {formatSeconds(videoEndSec)}
            </button>
            <button
              type="button"
              onClick={() => {
                const v = videoRef.current;
                if (!v) return;
                if (playingClipRange) {
                  v.pause();
                  setPlayingClipRange(false);
                  return;
                }
                try {
                  v.currentTime = videoStartSec;
                } catch {
                  // ignore seek error before metadata
                }
                setPlayingClipRange(true);
                void v.play().catch(() => setPlayingClipRange(false));
              }}
              className="rounded-full px-3 py-1.5 inline-flex items-center gap-1 cursor-pointer "
              style={{
                background: 'var(--ailora-surface-elevated)',
                border: '1px solid var(--ailora-border-subtle)',
                color: 'var(--ailora-text-primary)',
              }}
            >
              {playingClipRange ? (
                <Pause size={16} aria-hidden="true" />
              ) : (
                <Play size={16} aria-hidden="true" />
              )}
              <span>
                {playingClipRange ? copy.collection.pauseBtn : copy.collection.playRangeBtn}
              </span>
            </button>
          </div>

          <button
            type="button"
            onClick={() =>
              onCiteToChat({
                id: `lib-clip:${activeItem.id}:${Math.round(videoStartSec)}-${Math.round(videoEndSec)}`,
                kind: 'library',
                title: formatDisplayTitle(activeItem.title, copy, activeItem.mime_type),
                subtitle: `${formatSeconds(videoStartSec)} – ${formatSeconds(videoEndSec)}`,
                library_item_id: activeItem.id,
                content: copy.collection.citeClipContent(
                  activeItem.title,
                  formatSeconds(videoStartSec),
                  formatSeconds(videoEndSec),
                ),
              })
            }
            className="ailora-btn ailora-btn-seal rounded-full shrink-0"
          >
            {copy.collection.citeClipBtn}
          </button>
        </div>
      </div>
    );
  }

  if (activeItemKind === 'audio') {
    /* Audio Paper Card */
    return (
      <div className="collection-doc-sheet rounded-card p-8 flex flex-col items-center justify-center gap-5 min-h-[240px]">
        <div
          className="w-14 h-14 rounded-2xl flex items-center justify-center"
          style={{
            background: 'var(--ailora-surface-subtle)',
            color: 'var(--ailora-accent-seal)',
          }}
        >
          <Music size={24} aria-hidden="true" />
        </div>
        <audio
          src={`/api/library/${encodeURIComponent(activeItem.id)}/raw`}
          controls
          className="w-full max-w-[460px]"
        />
      </div>
    );
  }

  if (activeItemKind === 'pdf') {
    /* PDF Document Embed Frame */
    return (
      <iframe
        title={activeItem.title}
        src={`/api/library/${encodeURIComponent(activeItem.id)}/raw`}
        className="collection-pdf-frame w-full rounded-card border-0 shadow-card"
        style={{
          background: 'var(--ailora-surface-paper)',
        }}
      />
    );
  }

  if (activeItemKind === 'code') {
    /* Structured Code / JSON Viewer & Inline Editor */
    return editingDoc ? (
      <div className="collection-doc-sheet rounded-card overflow-hidden">
        <div
          className="flex items-center justify-between px-4 py-2 text-xs ailora-mono"
          style={{
            background: 'var(--ailora-surface-subtle)',
            borderBottom: '1px solid var(--ailora-border-subtle)',
            color: 'var(--ailora-text-secondary)',
          }}
        >
          <span>{resolveCodeBadge(activeItem.title, activeItem.mime_type)}</span>
          <span className="tabular-nums">
            {docLineCount} {copy.collection.linesSuffix}
          </span>
        </div>
        <textarea
          ref={docTextareaRef}
          aria-label={copy.fieldEditorLabel}
          value={rawText}
          spellCheck={false}
          onChange={(e) => onChangeRawText(e.target.value)}
          onKeyDown={(e) => {
            if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === 's') {
              e.preventDefault();
              onSaveDoc();
            }
          }}
          rows={14}
          className="collection-editor-textarea w-full p-5 border-0 bg-transparent ailora-mono text-xs leading-[1.65] resize-none outline-none"
          style={{
            color: 'var(--ailora-text-primary)',
          }}
        />
      </div>
    ) : (
      <div ref={codeReaderRef} className="w-full min-w-0">
        <CodeBlock
          code={rawText || ' '}
          language={
            activeItem.title.split('.').pop()?.toUpperCase() ||
            activeItem.mime_type.split('/').pop()?.toUpperCase() ||
            'TXT'
          }
          lineCountLabel={`${(rawText || '').split('\n').length} ${copy.collection.linesUnit}`}
          copyLabel={copy.collection.copyCodeAria}
          copiedLabel={copy.collection.copiedCodeAria}
        />
      </div>
    );
  }

  if (activeItemKind === 'markdown') {
    /* Editorial Markdown Manuscript Reader + Quiet Formatting Editor */
    return editingDoc ? (
      <div
        className={`collection-doc-sheet rounded-card ${
          splitPreview ? 'collection-doc-sheet-split' : 'overflow-hidden'
        }`}
      >
        <div className="collection-format-toolbar">
          <button
            type="button"
            aria-label={copy.formatHeading1}
            onClick={() => applyDocFormat('# ', '', true)}
            className="icon-btn"
          >
            <Heading1 size={16} aria-hidden="true" />
          </button>
          <button
            type="button"
            aria-label={copy.formatHeading2}
            onClick={() => applyDocFormat('## ', '', true)}
            className="icon-btn"
          >
            <Heading2 size={16} aria-hidden="true" />
          </button>
          <button
            type="button"
            aria-label={copy.formatBold}
            onClick={() => applyDocFormat('**', '**')}
            className="icon-btn"
          >
            <Bold size={16} aria-hidden="true" />
          </button>
          <button
            type="button"
            aria-label={copy.formatItalic}
            onClick={() => applyDocFormat('_', '_')}
            className="icon-btn"
          >
            <Italic size={16} aria-hidden="true" />
          </button>
          <button
            type="button"
            aria-label={copy.formatQuote}
            onClick={() => applyDocFormat('> ', '', true)}
            className="icon-btn"
          >
            <Quote size={16} aria-hidden="true" />
          </button>
          <button
            type="button"
            aria-label={copy.formatBulletList}
            onClick={() => applyDocFormat('- ', '', true)}
            className="icon-btn"
          >
            <List size={16} aria-hidden="true" />
          </button>
          <button
            type="button"
            aria-label={copy.formatCode}
            onClick={() => applyDocFormat('`', '`')}
            className="icon-btn"
          >
            <Code2 size={16} aria-hidden="true" />
          </button>
        </div>

        <div
          className={splitPreview ? 'collection-editor-split grid grid-cols-1 lg:grid-cols-2' : ''}
        >
          <textarea
            ref={docTextareaRef}
            value={rawText}
            aria-label={copy.fieldEditorLabel}
            onChange={(e) => onChangeRawText(e.target.value)}
            onKeyDown={(e) => {
              if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === 's') {
                e.preventDefault();
                onSaveDoc();
              }
            }}
            rows={12}
            className="collection-editor-textarea w-full p-5 sm:p-6 border-0 bg-transparent ailora-serif text-md leading-[1.82] resize-none outline-none"
            style={{
              color: 'var(--ailora-text-primary)',
            }}
          />
          {splitPreview ? (
            <div
              ref={splitPreviewRef}
              className="collection-split-preview p-5 sm:p-6 ailora-serif text-md leading-[1.82]"
            >
              {renderLiteraryMarkdown(rawText || ' ')}
            </div>
          ) : null}
        </div>

        <div
          className="flex items-center justify-between px-5 py-2 text-xs"
          style={{
            borderTop: '1px solid var(--ailora-border-subtle)',
            color: 'var(--ailora-text-muted)',
          }}
        >
          <span className="tabular-nums">
            {docCharCount} {copy.collection.charsSuffix} · {docLineCount}{' '}
            {copy.collection.linesSuffix}
          </span>
          <span>{copy.collection.saveShortcutHint}</span>
        </div>
      </div>
    ) : (
      <article
        onDoubleClick={() => onSetEditingDoc(true)}
        className="collection-doc-sheet mx-auto max-w-[760px] rounded-card px-6 py-7 sm:px-10 sm:py-9 mb-6 ailora-serif text-md leading-[1.84]"
      >
        {renderLiteraryMarkdown(rawText || ' ')}
      </article>
    );
  }

  if (
    activeItemKind === 'spreadsheet' ||
    activeItemKind === 'slides' ||
    activeItemKind === 'document' ||
    activeItemKind === 'binary'
  ) {
    return (
      <CollectionOfficePreview
        activeItem={activeItem}
        activeItemKind={activeItemKind}
        copy={copy}
        officePreview={officePreview}
        officePreviewLoading={officePreviewLoading}
        activeSheetIdx={activeSheetIdx}
        onActiveSheetIdxChange={onActiveSheetIdxChange}
      />
    );
  }

  return null;
}

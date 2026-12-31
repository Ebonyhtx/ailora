import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { FileSpreadsheet, Film, Presentation } from 'lucide-react';
import { AnimatedFileText as FileText, AnimatedVolume as Volume2 } from '../motion/icons/index.js';
import { ailoraApi } from '../../lib/api.js';
import { getCopy } from '../../lib/i18n.js';
import { useTiltSpotlight } from '../../lib/use-tilt-spotlight.js';
import type { LocaleCode, OfficePreviewPayload } from '../../lib/types.js';
import { classifyAttachmentVisualKind, isSafeHttpOrRelativeUrl } from './stream-parsing.js';

export interface InlineStreamFileCardProps {
  readonly title: string;
  readonly mimeType: string;
  readonly bytes?: number | undefined;
  readonly summary?: string | undefined;
  readonly libraryItemId?: string | undefined;
  readonly url?: string | undefined;
  readonly locale: LocaleCode;
  readonly onOpenAttachment?: ((libraryItemId: string) => void) | undefined;
  readonly onOpenImageLightbox: (imgUrl: string, label: string) => void;
}

export function InlineStreamFileCard({
  title,
  mimeType,
  bytes,
  summary,
  libraryItemId,
  url,
  locale,
  onOpenAttachment,
  onOpenImageLightbox,
}: InlineStreamFileCardProps) {
  const copy = getCopy(locale);
  const [previewEntry, setPreviewEntry] = useState<{
    readonly itemId: string;
    readonly payload: OfficePreviewPayload;
  } | null>(null);
  const kind = classifyAttachmentVisualKind(mimeType, title);
  const rawSrc = libraryItemId
    ? `/api/library/${encodeURIComponent(libraryItemId)}/raw`
    : isSafeHttpOrRelativeUrl(url);
  const isDocCard = Boolean(libraryItemId && kind === 'doc');
  const docCardRef = useRef<HTMLButtonElement | null>(null);
  const [inView, setInView] = useState<boolean>(() => typeof IntersectionObserver !== 'function');

  useEffect(() => {
    if (!isDocCard || inView) return;
    if (typeof IntersectionObserver !== 'function') {
      setInView(true);
      return;
    }
    const el = docCardRef.current;
    if (!el) return;
    const observer = new IntersectionObserver(
      (entries) => {
        if (entries.some((entry) => entry.isIntersecting)) {
          setInView(true);
          observer.disconnect();
        }
      },
      { rootMargin: '240px' },
    );
    observer.observe(el);
    return () => observer.disconnect();
  }, [inView, isDocCard]);

  useEffect(() => {
    if (
      !inView ||
      !isDocCard ||
      !libraryItemId ||
      summary ||
      (bytes !== undefined && bytes > 512_000)
    ) {
      return;
    }
    if (typeof ailoraApi?.getLibraryPreview !== 'function') return;
    let active = true;
    void ailoraApi
      .getLibraryPreview(libraryItemId)
      .then((res) => {
        if (active && res) setPreviewEntry({ itemId: libraryItemId, payload: res });
      })
      .catch(() => undefined);
    return () => {
      active = false;
    };
  }, [bytes, inView, isDocCard, libraryItemId, summary]);

  const preview =
    previewEntry && previewEntry.itemId === libraryItemId ? previewEntry.payload : null;

  const docExcerpt = useMemo(() => {
    if (!preview) return { heading: undefined, body: undefined };
    if (preview.kind === 'text') {
      const lines = preview.text
        .slice(0, 1400)
        .split(/\r?\n/)
        .map((l) => l.trim())
        .filter((l) => l.length > 0 && !/^[-*_]{3,}$/.test(l) && !l.startsWith('```'));
      let heading: string | undefined;
      const bodyParts: string[] = [];
      for (const line of lines) {
        if (!heading && /^#{1,3}\s+/.test(line)) {
          heading = line.replace(/^#{1,3}\s+/, '').trim();
          continue;
        }
        const cleaned = line
          .replace(/^#+\s+/, '')
          .replace(/^>\s?/, '')
          .replace(/\*\*([^*]+)\*\*/g, '$1')
          .replace(/`([^`]+)`/g, '$1')
          .trim();
        if (cleaned) bodyParts.push(cleaned);
        if (bodyParts.join(' ').length >= 160) break;
      }
      return {
        heading,
        body: bodyParts.join(' ').slice(0, 160) || undefined,
      };
    }
    if (preview.kind === 'document') {
      return {
        heading: undefined,
        body: preview.paragraphs.slice(0, 2).join(' ').slice(0, 160) || undefined,
      };
    }
    return { heading: undefined, body: undefined };
  }, [preview]);

  const docTilt = useTiltSpotlight<HTMLButtonElement>();
  const assignDocCardRef = useCallback(
    (node: HTMLButtonElement | null) => {
      docCardRef.current = node;
      docTilt.ref.current = node;
    },
    [docTilt.ref],
  );

  if (kind === 'image' && rawSrc) {
    return (
      <div className="inline-flex flex-col gap-1 min-w-0 max-w-full overflow-hidden">
        <button
          type="button"
          onClick={() => onOpenImageLightbox(rawSrc, title)}
          className="border-0 bg-transparent p-0 cursor-pointer rounded-2xl overflow-hidden block max-w-full shadow-card"
        >
          <img
            src={rawSrc}
            alt={title}
            width={280}
            height={210}
            loading="lazy"
            decoding="async"
            className="w-auto h-auto max-h-60 max-w-[min(280px,100%)] object-contain rounded-2xl block"
          />
        </button>
      </div>
    );
  }

  if (kind === 'video' && rawSrc) {
    return (
      <figure className="content-block-figure flex flex-col w-full min-w-0 max-w-[min(360px,100%)] overflow-hidden">
        <video
          controls
          preload="metadata"
          src={rawSrc}
          className="w-full max-w-full max-h-64 rounded-2xl bg-black/5 block"
        />
        <figcaption className="mt-1 flex items-center justify-between gap-2 min-w-0 max-w-full overflow-hidden text-xs text-[var(--ailora-text-muted)]">
          <span className="block min-w-0 flex-1 truncate" title={title}>
            {title}
          </span>
          {libraryItemId && onOpenAttachment ? (
            <button
              type="button"
              onClick={() => onOpenAttachment(libraryItemId)}
              className="shrink-0 whitespace-nowrap border-0 bg-transparent p-0 text-xs cursor-pointer underline"
              style={{ color: 'var(--ailora-accent-seal)' }}
            >
              {copy.chat.fileOpen}
            </button>
          ) : null}
        </figcaption>
      </figure>
    );
  }

  if (kind === 'audio' && rawSrc) {
    return (
      <div className="content-block-card w-full min-w-0 max-w-[min(340px,100%)] overflow-hidden">
        <div className="flex items-center justify-between gap-2 min-w-0 max-w-full overflow-hidden text-xs font-medium mb-1.5 text-[var(--ailora-text-secondary)]">
          <span className="inline-flex items-center gap-1.5 min-w-0 flex-1 max-w-full overflow-hidden">
            <Volume2 size={16} className="shrink-0" aria-hidden="true" />
            <span className="block min-w-0 flex-1 truncate" title={title}>
              {title}
            </span>
          </span>
        </div>
        <audio controls src={rawSrc} className="w-full max-w-full h-9" />
      </div>
    );
  }

  const extBadge =
    /\.([a-z0-9]+)$/i.exec(title.trim())?.[1]?.toUpperCase() ??
    (kind === 'table' ? 'XLSX' : kind === 'slides' ? 'PPTX' : kind === 'pdf' ? 'PDF' : 'DOC');
  const IconComp =
    kind === 'table'
      ? FileSpreadsheet
      : kind === 'slides'
        ? Presentation
        : kind === 'video'
          ? Film
          : FileText;

  const openItemFull = () => {
    if (libraryItemId && onOpenAttachment) {
      onOpenAttachment(libraryItemId);
    } else if (rawSrc) {
      window.open(rawSrc, '_blank', 'noopener,noreferrer');
    }
  };

  if (isDocCard) {
    const displayTitle =
      docExcerpt.heading || title.replace(/\.(?:md|markdown|txt|docx?|html?)$/i, '') || title;
    const excerptLine = docExcerpt.body || summary;
    return (
      <button
        type="button"
        onClick={openItemFull}
        ref={assignDocCardRef}
        onPointerMove={docTilt.onPointerMove}
        onPointerLeave={docTilt.onPointerLeave}
        className="deliverable-doc-card tilt-spotlight"
        aria-label={`${copy.chat.openItemAriaPrefix}${title}`}
      >
        <span className="deliverable-doc-body">
          <span className="deliverable-doc-title" title={displayTitle}>
            {displayTitle}
          </span>
          {excerptLine ? (
            <span className="deliverable-doc-excerpt">{excerptLine}</span>
          ) : (
            <span
              className="deliverable-doc-excerpt deliverable-doc-placeholder"
              aria-hidden="true"
            >
              <span className="deliverable-doc-placeholder-line" />
              <span className="deliverable-doc-placeholder-line" />
            </span>
          )}
        </span>
        <span className="deliverable-doc-foot">
          <span className="deliverable-doc-badge">{extBadge}</span>
          <span className="deliverable-doc-name" title={title}>
            {title}
          </span>
        </span>
      </button>
    );
  }

  return (
    <div className="w-full min-w-0 max-w-[min(460px,100%)] overflow-hidden space-y-2">
      <div className="content-block-file-pill justify-between">
        <button
          type="button"
          onClick={openItemFull}
          className="flex items-center gap-2.5 min-w-0 max-w-full flex-1 overflow-hidden border-0 bg-transparent p-0 text-left cursor-pointer"
        >
          <span
            className="w-8 h-8 rounded-xl shrink-0 inline-flex items-center justify-center"
            style={{
              background: 'var(--ailora-surface-subtle)',
              color:
                kind === 'table'
                  ? 'var(--ailora-accent-sage)'
                  : kind === 'slides'
                    ? 'var(--ailora-accent-seal)'
                    : 'var(--ailora-accent-indigo)',
            }}
          >
            <IconComp size={16} aria-hidden="true" />
          </span>
          <span className="min-w-0 max-w-full flex-1 overflow-hidden">
            <span
              className="block min-w-0 max-w-full text-xs font-medium truncate text-[var(--ailora-text-primary)]"
              title={title}
            >
              {title}
            </span>
            <span className="block min-w-0 max-w-full text-xs truncate text-[var(--ailora-text-muted)]">
              {[extBadge, summary].filter(Boolean).join(' · ')}
            </span>
          </span>
          {(libraryItemId && onOpenAttachment) || rawSrc ? (
            <span
              className="shrink-0 whitespace-nowrap text-xs font-medium"
              style={{ color: 'var(--ailora-accent-seal)' }}
            >
              {copy.chat.fileOpen}
            </span>
          ) : null}
        </button>
      </div>
    </div>
  );
}

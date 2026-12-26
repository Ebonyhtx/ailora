import type { RefObject } from 'react';
import {
  AnimatedChevronLeft as ChevronLeft,
  AnimatedChevronRight as ChevronRight,
  AnimatedX as X,
} from '../motion/icons/index.js';
import { formatChatCopy } from '../../lib/copy/chat.js';
import type { CopyBundle } from '../../lib/i18n.js';
import type { LocaleCode } from '../../lib/types.js';
import { InlineStreamFileCard } from './InlineStreamFileCard.js';
import {
  groupDeliveryItemsByWorker,
  type DeliveryGroupItem,
  type LightboxGalleryState,
} from './stream-parsing.js';

export interface StreamOverlaysProps {
  readonly copy: CopyBundle;
  readonly locale: LocaleCode;
  readonly deliveryOverlay: { readonly items: readonly DeliveryGroupItem[] } | null;
  readonly deliveryOverlayRef: RefObject<HTMLDivElement | null>;
  readonly onCloseDeliveryOverlay: () => void;
  readonly onOpenAttachment?: ((libraryItemId: string) => void) | undefined;
  readonly lightbox: LightboxGalleryState | null;
  readonly lightboxRef: RefObject<HTMLDivElement | null>;
  readonly onSetLightbox: (
    next:
      | LightboxGalleryState
      | null
      | ((prev: LightboxGalleryState | null) => LightboxGalleryState | null),
  ) => void;
}

export function StreamOverlays({
  copy,
  locale,
  deliveryOverlay,
  deliveryOverlayRef,
  onCloseDeliveryOverlay,
  onOpenAttachment,
  lightbox,
  lightboxRef,
  onSetLightbox,
}: StreamOverlaysProps) {
  const activeLightboxItem = lightbox ? (lightbox.items[lightbox.index] ?? null) : null;

  return (
    <>
      {deliveryOverlay ? (
        <div
          ref={deliveryOverlayRef}
          tabIndex={-1}
          className="delivery-group-overlay"
          role="dialog"
          aria-modal="true"
          aria-label={copy.chat.allDeliverables}
          onClick={onCloseDeliveryOverlay}
        >
          <div className="delivery-group-overlay-inner" onClick={(e) => e.stopPropagation()}>
            <div className="delivery-group-overlay-head">
              <div>
                <div className="ailora-serif text-base font-medium">
                  {copy.chat.allDeliverables}
                </div>
                <div className="text-xs" style={{ color: 'var(--ailora-text-muted)' }}>
                  {formatChatCopy(copy.chat.deliverablesCountTemplate, {
                    count: deliveryOverlay.items.length,
                  })}
                </div>
              </div>
              <button
                type="button"
                aria-label={copy.closeLabel}
                onClick={onCloseDeliveryOverlay}
                className="icon-btn"
              >
                <X size={18} aria-hidden="true" className="ailora-sig sig-close" />
              </button>
            </div>
            <div className="delivery-group-overlay-list ailora-scroll">
              {(() => {
                const groups = groupDeliveryItemsByWorker(deliveryOverlay.items);
                const showHeaders = groups.length > 1;
                return groups.map((group, groupIdx) => (
                  <section
                    key={`${group.label || 'root'}-${groupIdx}`}
                    className="delivery-group-section"
                  >
                    {showHeaders ? (
                      <div className="delivery-group-worker-label">{group.label || 'Ailora'}</div>
                    ) : null}
                    <div className="delivery-group-grid" data-count={group.items.length}>
                      {group.items.map((item) => (
                        <InlineStreamFileCard
                          key={item.library_item_id}
                          title={item.title}
                          mimeType={item.mime_type ?? ''}
                          bytes={item.bytes}
                          libraryItemId={item.library_item_id}
                          locale={locale}
                          onOpenAttachment={onOpenAttachment}
                          onOpenImageLightbox={(imgUrl, label) =>
                            onSetLightbox({ items: [{ url: imgUrl, label }], index: 0 })
                          }
                        />
                      ))}
                    </div>
                  </section>
                ));
              })()}
            </div>
          </div>
        </div>
      ) : null}

      {lightbox && activeLightboxItem ? (
        <div
          ref={lightboxRef}
          tabIndex={-1}
          className="content-block-lightbox"
          role="dialog"
          aria-modal="true"
          aria-label={copy.lightboxLabel}
          onClick={() => onSetLightbox(null)}
        >
          <div className="content-block-lightbox-inner" onClick={(e) => e.stopPropagation()}>
            <button
              type="button"
              aria-label={copy.closeLabel}
              onClick={() => onSetLightbox(null)}
              className="ailora-hit content-block-lightbox-close"
            >
              <X size={18} aria-hidden="true" className="ailora-sig sig-close" />
            </button>
            {activeLightboxItem.video_url ? (
              <video
                src={activeLightboxItem.video_url}
                poster={activeLightboxItem.url}
                controls
                preload="metadata"
                autoPlay
                loop
                playsInline
                className="max-h-[76dvh] max-w-[86vw] rounded-2xl block"
              />
            ) : (
              <img
                src={activeLightboxItem.url}
                alt={
                  activeLightboxItem.caption ?? activeLightboxItem.label ?? copy.chat.lightboxAlt
                }
                decoding="async"
                className="max-h-[76dvh] max-w-[86vw] rounded-2xl object-contain block"
              />
            )}
            {activeLightboxItem.caption || activeLightboxItem.label ? (
              <div className="mt-3 ailora-serif text-sm text-center text-[#faf7f0]">
                {activeLightboxItem.caption ?? activeLightboxItem.label}
              </div>
            ) : null}
            {lightbox.items.length > 1 ? (
              <div className="mt-3 flex items-center justify-center gap-4">
                <button
                  type="button"
                  aria-label={copy.previousImage}
                  onClick={() =>
                    onSetLightbox((prev) =>
                      prev
                        ? {
                            ...prev,
                            index: (prev.index - 1 + prev.items.length) % prev.items.length,
                          }
                        : null,
                    )
                  }
                  className="ailora-hit rounded-full p-2 border border-white/25 bg-black/40 text-white cursor-pointer"
                >
                  <ChevronLeft size={16} aria-hidden="true" />
                </button>
                <span className="text-xs text-white/80 tabular-nums">
                  {lightbox.index + 1} / {lightbox.items.length}
                </span>
                <button
                  type="button"
                  aria-label={copy.nextImage}
                  onClick={() =>
                    onSetLightbox((prev) =>
                      prev ? { ...prev, index: (prev.index + 1) % prev.items.length } : null,
                    )
                  }
                  className="ailora-hit rounded-full p-2 border border-white/25 bg-black/40 text-white cursor-pointer"
                >
                  <ChevronRight size={16} aria-hidden="true" />
                </button>
              </div>
            ) : null}
          </div>
        </div>
      ) : null}
    </>
  );
}

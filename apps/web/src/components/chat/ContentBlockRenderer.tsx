import {
  DeclarativeAnswerRecordSchema,
  DeclarativeUiComponentSchema,
  validateDeclarativeAnswer,
  type DeclarativeAnswerPayload,
  type DeclarativeAnswerRecord,
} from '@ailora/protocol';
import {
  AnimatedBadgeAlert as AlertCircle,
  AnimatedExternalLink as ExternalLink,
  AnimatedVolume as Volume2,
} from '../motion/icons/index.js';
import { DeclarativeBlockCard } from '../DeclarativeBlockCard.js';
import { formatChatCopy } from '../../lib/copy/chat.js';
import type { CopyBundle } from '../../lib/i18n.js';
import { renderLiteraryMarkdown } from '../../lib/markdown.js';
import { prefersReducedMotion } from '../../lib/theme.js';
import type { ContentBlock, LocaleCode, MessageRecord } from '../../lib/types.js';
import { BoardPreviewCard } from './BoardPreviewCard.js';
import { renderChartBlock } from './ChartBlock.js';
import { InlineStreamFileCard } from './InlineStreamFileCard.js';
import {
  groupDeliveryItemsByWorker,
  isSafeHttpOrRelativeUrl,
  type DeliveryGroupItem,
  type LightboxGalleryState,
  type ParsedDialogueOrSlip,
} from './stream-parsing.js';

export interface ContentBlockRendererProps {
  readonly block: ContentBlock;
  readonly msg: MessageRecord;
  readonly parsed: ParsedDialogueOrSlip;
  readonly copy: CopyBundle;
  readonly locale: LocaleCode;
  readonly onOpenAttachment?: ((libraryItemId: string) => void) | undefined;
  readonly onOpenBoard?: ((boardId: string) => void) | undefined;
  readonly onSubmitDeclarativeAnswer?:
    | ((
        messageId: string,
        blockId: string,
        payload: DeclarativeAnswerPayload,
      ) => Promise<DeclarativeAnswerRecord>)
    | undefined;
  readonly onOpenLightbox: (state: LightboxGalleryState) => void;
  readonly onOpenDeliveryOverlay: (overlay: {
    readonly groupId: string;
    readonly items: readonly DeliveryGroupItem[];
  }) => void;
}

export function ContentBlockRenderer({
  block,
  msg,
  parsed,
  copy,
  locale,
  onOpenAttachment,
  onOpenBoard,
  onSubmitDeclarativeAnswer,
  onOpenLightbox,
  onOpenDeliveryOverlay,
}: ContentBlockRendererProps) {
  switch (block.type) {
    case 'text':
      return <div>{renderLiteraryMarkdown(block.text)}</div>;
    case 'image':
      return (
        <figure className="content-block-figure">
          <button
            type="button"
            onClick={() =>
              onOpenLightbox({
                items: [
                  {
                    url: block.url,
                    ...(block.alt ? { label: block.alt } : {}),
                    ...(block.caption ? { caption: block.caption } : {}),
                  },
                ],
                index: 0,
              })
            }
            className="border-0 bg-transparent p-0 cursor-pointer block rounded-2xl overflow-hidden"
          >
            <img
              src={block.url}
              alt={block.alt ?? block.caption ?? copy.chat.companionArtworkAlt}
              width={640}
              height={480}
              loading="lazy"
              decoding="async"
              className="w-auto h-auto max-h-72 max-w-full rounded-2xl object-cover block"
            />
          </button>
          {block.caption ? (
            <figcaption className="mt-1.5 text-xs text-[var(--ailora-text-muted)]">
              {block.caption}
            </figcaption>
          ) : null}
        </figure>
      );
    case 'gallery': {
      const reducedMotion = prefersReducedMotion();
      return (
        <div className="content-block-gallery-wrap">
          {block.title ? (
            <div className="ailora-serif text-sm font-medium mb-2 text-[var(--ailora-text-primary)]">
              {block.title}
            </div>
          ) : null}
          <div className="content-block-gallery">
            {block.images.map((img, iIdx) => {
              const videoUrl = (img as { video_url?: string | undefined }).video_url;
              return (
                <button
                  key={`${img.url}-${iIdx}`}
                  type="button"
                  onClick={() =>
                    onOpenLightbox({
                      items: block.images.map((it) => {
                        const vUrl = (it as { video_url?: string | undefined }).video_url;
                        return {
                          url: it.url,
                          ...(vUrl ? { video_url: vUrl } : {}),
                          ...(it.label ? { label: it.label } : {}),
                          ...(it.caption ? { caption: it.caption } : {}),
                        };
                      }),
                      index: iIdx,
                    })
                  }
                  className="content-block-gallery-tile"
                >
                  {videoUrl && !reducedMotion ? (
                    <video
                      src={videoUrl}
                      poster={img.url}
                      preload="metadata"
                      muted
                      loop
                      autoPlay
                      playsInline
                      aria-label={
                        img.caption ??
                        img.label ??
                        formatChatCopy(copy.chat.galleryStateAlt, { index: iIdx + 1 })
                      }
                      className="w-full aspect-square object-cover rounded-xl block"
                    />
                  ) : (
                    <img
                      src={img.url}
                      alt={
                        img.caption ??
                        img.label ??
                        formatChatCopy(copy.chat.galleryImageAlt, { index: iIdx + 1 })
                      }
                      width={400}
                      height={400}
                      loading="lazy"
                      decoding="async"
                      className="w-full aspect-square object-cover rounded-xl block"
                    />
                  )}
                  {img.label ? (
                    <span className="mt-1.5 block text-xs font-medium text-[var(--ailora-text-secondary)] truncate">
                      {img.label}
                    </span>
                  ) : null}
                </button>
              );
            })}
          </div>
        </div>
      );
    }
    case 'video':
      return (
        <figure className="content-block-figure">
          <video
            controls
            preload="metadata"
            poster={block.poster_url}
            src={block.url}
            className="w-full max-h-72 rounded-2xl bg-black/5"
          />
          {block.caption ? (
            <figcaption className="mt-1.5 text-xs text-[var(--ailora-text-muted)]">
              {block.caption}
            </figcaption>
          ) : null}
        </figure>
      );
    case 'audio':
      return (
        <div className="content-block-card">
          <div className="flex items-center gap-2 text-xs font-medium mb-2 text-[var(--ailora-text-secondary)]">
            <Volume2 size={16} aria-hidden="true" />
            <span>{block.title ?? copy.chat.audioNoteFallback}</span>
          </div>
          <audio controls src={block.url} className="w-full" />
        </div>
      );
    case 'file':
      return (
        <InlineStreamFileCard
          title={block.title}
          mimeType={block.mime_type}
          bytes={block.bytes}
          summary={block.summary}
          libraryItemId={block.library_item_id}
          url={block.url}
          locale={locale}
          onOpenAttachment={onOpenAttachment}
          onOpenImageLightbox={(imgUrl, label) =>
            onOpenLightbox({ items: [{ url: imgUrl, label }], index: 0 })
          }
        />
      );
    case 'delivery_group': {
      const allItems = block.items;
      const previewItems = allItems.length > 3 ? allItems.slice(0, 3) : allItems;
      const previewGroups = groupDeliveryItemsByWorker(previewItems);
      const showWorkerHeaders = previewGroups.length > 1;
      const renderCard = (item: DeliveryGroupItem, keySuffix: string) => (
        <InlineStreamFileCard
          key={`${item.library_item_id}-${keySuffix}`}
          title={item.title}
          mimeType={item.mime_type ?? ''}
          bytes={item.bytes}
          libraryItemId={item.library_item_id}
          locale={locale}
          onOpenAttachment={onOpenAttachment}
          onOpenImageLightbox={(imgUrl, label) =>
            onOpenLightbox({ items: [{ url: imgUrl, label }], index: 0 })
          }
        />
      );
      return (
        <div
          className="delivery-group"
          data-group-id={block.group_id}
          data-total={allItems.length}
          data-acceptance-status={block.acceptance_status}
        >
          {block.acceptance_status === 'env_unavailable' ? (
            <div className="delivery-group-pending" role="note">
              <AlertCircle size={14} aria-hidden="true" />
              <span>{copy.chat.pendingCheckBadge}</span>
            </div>
          ) : null}
          {previewGroups.map((group, groupIdx) => (
            <section
              key={`${group.label || 'root'}-${groupIdx}`}
              className="delivery-group-section"
            >
              {showWorkerHeaders ? (
                <div className="delivery-group-worker-label">{group.label || 'Ailora'}</div>
              ) : null}
              <div className="delivery-group-grid" data-count={group.items.length}>
                {group.items.map((item, itemIdx) =>
                  renderCard(item, `preview-${groupIdx}-${itemIdx}`),
                )}
              </div>
            </section>
          ))}
          {allItems.length > 3 ? (
            <button
              type="button"
              className="delivery-group-more-btn"
              onClick={() => onOpenDeliveryOverlay({ groupId: block.group_id, items: allItems })}
            >
              {formatChatCopy(copy.chat.deliveryMore, { count: allItems.length - 3 })}
            </button>
          ) : null}
        </div>
      );
    }
    case 'board_preview':
      return <BoardPreviewCard block={block} locale={locale} onOpenBoard={onOpenBoard} />;
    case 'comparison_table':
    case 'slider':
    case 'rating': {
      const parsedBlock = DeclarativeUiComponentSchema.safeParse(block);
      if (!parsedBlock.success) return null;
      const rawAnswer = parsed.blockAnswers?.[parsedBlock.data.id];
      const parsedAnswer =
        rawAnswer === undefined ? null : DeclarativeAnswerRecordSchema.safeParse(rawAnswer);
      const existingAnswer =
        parsedAnswer?.success &&
        parsedAnswer.data.block_id === parsedBlock.data.id &&
        parsedAnswer.data.type === parsedBlock.data.type &&
        validateDeclarativeAnswer(parsedBlock.data, parsedAnswer.data).ok
          ? parsedAnswer.data
          : undefined;
      return (
        <DeclarativeBlockCard
          block={parsedBlock.data}
          existingAnswer={existingAnswer}
          copy={copy.chat}
          locale={locale}
          onSubmit={
            onSubmitDeclarativeAnswer
              ? (payload) => onSubmitDeclarativeAnswer(msg.id, parsedBlock.data.id, payload)
              : undefined
          }
        />
      );
    }
    case 'table':
      return (
        <div className="content-block-card overflow-x-auto">
          {block.title ? (
            <div className="ailora-serif text-sm font-medium mb-2 text-[var(--ailora-text-primary)]">
              {block.title}
            </div>
          ) : null}
          <table className="w-full border-collapse text-xs">
            <thead>
              <tr className="border-b border-[var(--ailora-border-strong)]">
                {block.headers.map((h, hIdx) => (
                  <th
                    key={`th-${hIdx}`}
                    className="text-left py-1.5 px-2 font-medium text-[var(--ailora-text-secondary)]"
                  >
                    {h}
                  </th>
                ))}
              </tr>
            </thead>
            <tbody>
              {block.rows.map((row, rIdx) => (
                <tr
                  key={`tr-${rIdx}`}
                  className="border-b border-[var(--ailora-border-subtle)] last:border-0"
                >
                  {row.map((cell, cIdx) => (
                    <td
                      key={`td-${rIdx}-${cIdx}`}
                      className="py-1.5 px-2 text-[var(--ailora-text-primary)]"
                    >
                      {cell}
                    </td>
                  ))}
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      );
    case 'chart':
      return <div>{renderChartBlock(block)}</div>;
    case 'citation': {
      const safeHref = isSafeHttpOrRelativeUrl(block.source_uri);
      return (
        <div className="content-block-citation">
          <div className="flex items-center justify-between gap-2">
            <span className="text-xs font-medium text-[var(--ailora-text-primary)] truncate">
              {block.title}
            </span>
            {safeHref ? (
              <a
                href={safeHref}
                target="_blank"
                rel="noopener noreferrer"
                className="inline-flex items-center gap-1 text-xs shrink-0 text-[var(--ailora-accent-seal)] no-underline"
              >
                <ExternalLink size={16} aria-hidden="true" />
              </a>
            ) : null}
          </div>
          {block.snippet ? (
            <p className="mt-1 text-xs text-[var(--ailora-text-secondary)] line-clamp-2">
              {block.snippet}
            </p>
          ) : null}
        </div>
      );
    }
    default:
      return null;
  }
}

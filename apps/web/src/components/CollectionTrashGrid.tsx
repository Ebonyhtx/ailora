import type { CopyBundle } from '../lib/i18n.js';
import { AnimatedCheck as Check, AnimatedRotateCcw as RotateCcw } from './motion/icons/index.js';
import type { TrashListPayload } from '../lib/types.js';
import { formatDisplayTitle } from './collection-helpers.js';
import { PaperShimmer } from './PaperShimmer.js';

export interface CollectionTrashGridProps {
  readonly copy: CopyBundle;
  readonly trash: TrashListPayload | null | undefined;
  readonly trashCount: number;
  readonly hiddenBoardId?: string | null | undefined;
  readonly hiddenItemId?: string | null | undefined;
  readonly selectMode: boolean;
  readonly selectedBoardIds: readonly string[];
  readonly selectedItemIds: readonly string[];
  readonly trashBusyId: string | null;
  readonly onToggleBoardSelected: (id: string) => void;
  readonly onToggleItemSelected: (id: string) => void;
  readonly onTrashAction: (id: string, action: (id: string) => Promise<void>) => Promise<void>;
  readonly onRestoreBoard?: ((id: string) => Promise<void>) | undefined;
  readonly onRestoreLibraryItem?: ((id: string) => Promise<void>) | undefined;
  readonly canRestoreBoard: boolean;
  readonly canRestoreLibraryItem: boolean;
  readonly canPermanentDeleteBoard: boolean;
  readonly canPermanentDeleteLibraryItem: boolean;
  readonly onRequestPermanentDelete: (target: {
    readonly kind: 'board' | 'item';
    readonly id: string;
  }) => void;
}

export function CollectionTrashGrid({
  copy,
  trash,
  trashCount,
  hiddenBoardId = null,
  hiddenItemId = null,
  selectMode,
  selectedBoardIds,
  selectedItemIds,
  trashBusyId,
  onToggleBoardSelected,
  onToggleItemSelected,
  onTrashAction,
  onRestoreBoard,
  onRestoreLibraryItem,
  canRestoreBoard,
  canRestoreLibraryItem,
  canPermanentDeleteBoard,
  canPermanentDeleteLibraryItem,
  onRequestPermanentDelete,
}: CollectionTrashGridProps) {
  const visibleBoards = (trash?.boards ?? []).filter((tb) => tb.id !== hiddenBoardId);
  const visibleItems = (trash?.library_items ?? []).filter((ti) => ti.id !== hiddenItemId);
  const visibleCount =
    hiddenBoardId || hiddenItemId ? visibleBoards.length + visibleItems.length : trashCount;
  return visibleCount === 0 ? (
    <div
      className="ailora-empty-surface py-12 px-4 flex flex-col items-center justify-center gap-3 text-center text-xs ailora-serif"
      style={{ color: 'var(--ailora-text-muted)' }}
    >
      <PaperShimmer variant="empty" />
      <img
        src="/assets/editorial/empty-trash.webp"
        alt=""
        width={216}
        height={216}
        loading="lazy"
        decoding="async"
        aria-hidden="true"
        className="ailora-ink-cutout w-[196px] sm:w-[216px] h-auto"
      />
      <span>{copy.collectionTrashEmpty}</span>
    </div>
  ) : (
    <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 gap-3 items-start">
      {visibleBoards.map((tb) => {
        const daysText = copy.collection.trashDaysRemaining(tb.days_remaining);
        const busy = trashBusyId === tb.id;
        const selected = selectedBoardIds.includes(tb.id);
        return (
          <div
            key={tb.id}
            className="rounded-2xl p-4 space-y-3"
            onClick={() => {
              if (selectMode) onToggleBoardSelected(tb.id);
            }}
            style={{
              background: 'var(--ailora-surface-paper)',
              border: selected
                ? '1px solid var(--ailora-accent-seal)'
                : '1px solid var(--ailora-border-subtle)',
              cursor: selectMode ? 'pointer' : undefined,
            }}
          >
            <div className="flex items-start gap-2.5">
              {selectMode ? (
                <button
                  type="button"
                  aria-label={copy.collectionSelectedPrefix}
                  aria-pressed={selected}
                  onClick={(e) => {
                    e.stopPropagation();
                    onToggleBoardSelected(tb.id);
                  }}
                  className="collection-select-toggle relative mt-0.5 w-5 h-5 rounded-md shrink-0 flex items-center justify-center cursor-pointer after:content-[''] after:absolute after:-inset-3"
                  style={{
                    background: selected
                      ? 'var(--ailora-accent-seal)'
                      : 'var(--ailora-surface-elevated)',
                    border: selected
                      ? '1px solid var(--ailora-accent-seal)'
                      : '1px solid var(--ailora-border-strong)',
                    color: 'var(--ailora-accent-seal-ink)',
                  }}
                >
                  {selected ? <Check size={16} aria-hidden="true" /> : null}
                </button>
              ) : null}
              <div className="space-y-1 min-w-0 flex-1">
                <div className="flex items-center justify-between gap-2">
                  <span className="ailora-serif text-sm font-medium truncate">{tb.title}</span>
                  <span
                    className="rounded-full px-2 py-0.5 text-xs shrink-0"
                    style={{
                      background: 'var(--ailora-surface-subtle)',
                      color: 'var(--ailora-accent-seal)',
                    }}
                  >
                    {copy.collection.appBadge}
                  </span>
                </div>
                <div className="text-xs tabular-nums" style={{ color: 'var(--ailora-text-muted)' }}>
                  {daysText}
                </div>
              </div>
            </div>
            <div
              className="flex items-center justify-between gap-2 pt-1"
              onClick={(e) => e.stopPropagation()}
            >
              <button
                type="button"
                disabled={busy || !onRestoreBoard || !canRestoreBoard}
                onClick={() => {
                  const restore = onRestoreBoard;
                  if (!restore) return;
                  void onTrashAction(tb.id, () => restore(tb.id));
                }}
                className="rounded-full px-3 py-1.5 text-xs font-medium inline-flex items-center gap-1 border-0 cursor-pointer disabled:opacity-50"
                style={{
                  background: 'var(--ailora-surface-elevated)',
                  color: 'var(--ailora-text-primary)',
                }}
              >
                <RotateCcw size={16} aria-hidden="true" className="ailora-sig sig-refresh" />
                <span>{copy.collectionRestoreBtn}</span>
              </button>
              <button
                type="button"
                disabled={busy || !canPermanentDeleteBoard}
                onClick={() => onRequestPermanentDelete({ kind: 'board', id: tb.id })}
                className="rounded-full px-3 py-1.5 text-xs border-0 cursor-pointer disabled:opacity-50"
                style={{
                  background: 'transparent',
                  color: 'var(--ailora-accent-danger)',
                }}
              >
                {copy.collectionDeleteForeverBtn}
              </button>
            </div>
          </div>
        );
      })}

      {visibleItems.map((ti) => {
        const daysText = copy.collection.trashDaysRemaining(ti.days_remaining);
        const busy = trashBusyId === ti.id;
        const selected = selectedItemIds.includes(ti.id);
        return (
          <div
            key={ti.id}
            className="rounded-2xl p-4 space-y-3"
            onClick={() => {
              if (selectMode) onToggleItemSelected(ti.id);
            }}
            style={{
              background: 'var(--ailora-surface-paper)',
              border: selected
                ? '1px solid var(--ailora-accent-seal)'
                : '1px solid var(--ailora-border-subtle)',
              cursor: selectMode ? 'pointer' : undefined,
            }}
          >
            <div className="flex items-start gap-2.5">
              {selectMode ? (
                <button
                  type="button"
                  aria-label={copy.collectionSelectedPrefix}
                  aria-pressed={selected}
                  onClick={(e) => {
                    e.stopPropagation();
                    onToggleItemSelected(ti.id);
                  }}
                  className="collection-select-toggle relative mt-0.5 w-5 h-5 rounded-md shrink-0 flex items-center justify-center cursor-pointer after:content-[''] after:absolute after:-inset-3"
                  style={{
                    background: selected
                      ? 'var(--ailora-accent-seal)'
                      : 'var(--ailora-surface-elevated)',
                    border: selected
                      ? '1px solid var(--ailora-accent-seal)'
                      : '1px solid var(--ailora-border-strong)',
                    color: 'var(--ailora-accent-seal-ink)',
                  }}
                >
                  {selected ? <Check size={16} aria-hidden="true" /> : null}
                </button>
              ) : null}
              <div className="space-y-1 min-w-0 flex-1">
                <div className="flex items-center justify-between gap-2">
                  <span className="ailora-serif text-sm font-medium truncate">
                    {formatDisplayTitle(ti.title, copy, ti.mime_type)}
                  </span>
                </div>
                <div className="text-xs tabular-nums" style={{ color: 'var(--ailora-text-muted)' }}>
                  {daysText}
                </div>
              </div>
            </div>
            <div
              className="flex items-center justify-between gap-2 pt-1"
              onClick={(e) => e.stopPropagation()}
            >
              <button
                type="button"
                disabled={busy || !onRestoreLibraryItem || !canRestoreLibraryItem}
                onClick={() => {
                  const restore = onRestoreLibraryItem;
                  if (!restore) return;
                  void onTrashAction(ti.id, () => restore(ti.id));
                }}
                className="rounded-full px-3 py-1.5 text-xs font-medium inline-flex items-center gap-1 border-0 cursor-pointer disabled:opacity-50"
                style={{
                  background: 'var(--ailora-surface-elevated)',
                  color: 'var(--ailora-text-primary)',
                }}
              >
                <RotateCcw size={16} aria-hidden="true" className="ailora-sig sig-refresh" />
                <span>{copy.collectionRestoreBtn}</span>
              </button>
              <button
                type="button"
                disabled={busy || !canPermanentDeleteLibraryItem}
                onClick={() => onRequestPermanentDelete({ kind: 'item', id: ti.id })}
                className="rounded-full px-3 py-1.5 text-xs border-0 cursor-pointer disabled:opacity-50"
                style={{
                  background: 'transparent',
                  color: 'var(--ailora-accent-danger)',
                }}
              >
                {copy.collectionDeleteForeverBtn}
              </button>
            </div>
          </div>
        );
      })}
    </div>
  );
}

import { useEffect, useRef, useState } from 'react';
import { Ellipsis, Filter as FunnelSimple, Square } from 'lucide-react';
import type { CopyBundle } from '../../lib/i18n.js';
import type { CategoryFilter, CollectionSourceFilter } from '../collection-helpers.js';
import {
  AnimatedAlignLeft,
  AnimatedFolderOpen,
  AnimatedLayoutGrid,
  AnimatedTrash,
  AnimatedUpload,
  AnimatedChevronDown as CaretDown,
  AnimatedCheck as Check,
} from '../motion/icons/index.js';
import { Button } from '../ui/button.js';

export function useCollectionDragUpload(onUploadFile: (file: File) => Promise<void>) {
  const [dragOverUpload, setDragOverUpload] = useState(false);
  const dragDepthRef = useRef(0);

  const surfaceDragHandlers = {
    onDragEnter: (e: React.DragEvent<HTMLElement>) => {
      if (!e.dataTransfer?.types?.includes('Files')) return;
      e.preventDefault();
      dragDepthRef.current += 1;
      setDragOverUpload(true);
    },
    onDragOver: (e: React.DragEvent<HTMLElement>) => {
      if (!e.dataTransfer?.types?.includes('Files')) return;
      e.preventDefault();
    },
    onDragLeave: () => {
      dragDepthRef.current = Math.max(0, dragDepthRef.current - 1);
      if (dragDepthRef.current === 0) setDragOverUpload(false);
    },
    onDrop: (e: React.DragEvent<HTMLElement>) => {
      e.preventDefault();
      dragDepthRef.current = 0;
      setDragOverUpload(false);
      for (const f of Array.from(e.dataTransfer?.files ?? [])) void onUploadFile(f);
    },
  };

  return { dragOverUpload, surfaceDragHandlers };
}

export function CollectionDragUploadVeil({
  active,
  hint,
}: {
  readonly active: boolean;
  readonly hint: string;
}) {
  if (!active) return null;
  return (
    <div
      className="fixed inset-4 z-50 rounded-3xl flex items-center justify-center pointer-events-none backdrop-blur-sm"
      style={{
        background: 'color-mix(in srgb, var(--ailora-surface-paper) 84%, transparent)',
        border: '2px dashed var(--ailora-accent-seal)',
      }}
    >
      <div
        className="ailora-serif text-base font-medium"
        style={{ color: 'var(--ailora-accent-seal)' }}
      >
        {hint}
      </div>
    </div>
  );
}

export interface CollectionBrowseToolbarProps {
  readonly copy: CopyBundle;
  readonly filter: CategoryFilter;
  readonly sourceFilter: CollectionSourceFilter;
  readonly activeSourceLabel: string;
  readonly sourceChoicesAvailable: boolean;
  readonly sourceOptions: ReadonlyArray<{
    readonly key: CollectionSourceFilter;
    readonly label: string;
  }>;
  readonly viewMode: 'grid' | 'list';
  readonly selectMode: boolean;
  readonly hasSelectableItems: boolean;
  readonly trashCount: number;
  readonly categoryPills: React.ReactNode;
  readonly onSelectSourceFilter: (next: CollectionSourceFilter) => void;
  readonly onSelectViewMode: (next: 'grid' | 'list') => void;
  readonly onExitSelectMode: () => void;
  readonly onToggleSelectMode: () => void;
  readonly onUploadFile: (file: File) => Promise<void>;
  readonly onOpenDeviceFiles: () => void;
  readonly onOpenTrash: () => void;
}

export function CollectionBrowseToolbar({
  copy,
  filter,
  sourceFilter,
  activeSourceLabel,
  sourceChoicesAvailable,
  sourceOptions,
  viewMode,
  selectMode,
  hasSelectableItems,
  trashCount,
  categoryPills,
  onSelectSourceFilter,
  onSelectViewMode,
  onExitSelectMode,
  onToggleSelectMode,
  onUploadFile,
  onOpenDeviceFiles,
  onOpenTrash,
}: CollectionBrowseToolbarProps) {
  const [sourceMenuOpen, setSourceMenuOpen] = useState(false);
  const [manageMenuOpen, setManageMenuOpen] = useState(false);
  const sourceMenuRef = useRef<HTMLDivElement | null>(null);
  const manageMenuRef = useRef<HTMLDivElement | null>(null);
  const uploadInputRef = useRef<HTMLInputElement | null>(null);

  useEffect(() => {
    if (!sourceMenuOpen) return;
    const trigger = sourceMenuRef.current?.querySelector<HTMLButtonElement>(
      '[aria-haspopup="dialog"]',
    );
    const activeOption =
      sourceMenuRef.current?.querySelector<HTMLButtonElement>(
        '[role="menuitemradio"][aria-checked="true"]',
      ) ?? sourceMenuRef.current?.querySelectorAll<HTMLButtonElement>('button')[1];
    activeOption?.focus();
    const onPointerDown = (event: PointerEvent) => {
      if (
        sourceMenuRef.current &&
        event.target instanceof Node &&
        !sourceMenuRef.current.contains(event.target)
      ) {
        setSourceMenuOpen(false);
      }
    };
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        setSourceMenuOpen(false);
        trigger?.focus();
      }
    };
    window.addEventListener('pointerdown', onPointerDown);
    window.addEventListener('keydown', onKeyDown);
    return () => {
      window.removeEventListener('pointerdown', onPointerDown);
      window.removeEventListener('keydown', onKeyDown);
    };
  }, [sourceMenuOpen]);

  useEffect(() => {
    if (!manageMenuOpen) return;
    const onPointerDown = (event: PointerEvent) => {
      if (
        manageMenuRef.current &&
        event.target instanceof Node &&
        !manageMenuRef.current.contains(event.target)
      ) {
        setManageMenuOpen(false);
      }
    };
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') setManageMenuOpen(false);
    };
    window.addEventListener('pointerdown', onPointerDown);
    window.addEventListener('keydown', onKeyDown);
    return () => {
      window.removeEventListener('pointerdown', onPointerDown);
      window.removeEventListener('keydown', onKeyDown);
    };
  }, [manageMenuOpen]);

  const filterLabel =
    filter === 'all'
      ? copy.collection.filterAll
      : filter === 'apps'
        ? copy.collection.filterApps
        : filter === 'docs'
          ? copy.collection.filterDocs
          : filter === 'images'
            ? copy.collection.filterImages
            : filter === 'videos'
              ? copy.collection.filterVideos
              : copy.collection.filterFiles;

  return (
    <>
      <input
        ref={uploadInputRef}
        type="file"
        multiple
        aria-label={copy.collectionUpload}
        className="hidden"
        onChange={(e) => {
          for (const f of Array.from(e.target.files ?? [])) void onUploadFile(f);
          e.currentTarget.value = '';
        }}
      />
      {selectMode ? (
        <Button
          type="button"
          size="sm"
          variant="default"
          aria-pressed={true}
          onClick={onExitSelectMode}
          className="h-[44px] min-h-[44px] rounded-full px-3.5 text-xs font-medium shrink-0 whitespace-nowrap"
        >
          <Check size={14} weight="regular" aria-hidden="true" />
          <span>{copy.collectionSelectDoneBtn}</span>
        </Button>
      ) : null}
      <div ref={sourceMenuRef} className="relative">
        <Button
          type="button"
          size="sm"
          variant="outline"
          aria-label={copy.collection.sourceFilterTriggerAria(activeSourceLabel)}
          aria-haspopup="dialog"
          aria-expanded={sourceMenuOpen}
          data-active={filter !== 'all' || sourceFilter !== 'all' ? 'true' : undefined}
          onClick={() => {
            setManageMenuOpen(false);
            setSourceMenuOpen((open) => !open);
          }}
          className="h-[44px] min-h-[44px] rounded-full px-3.5 text-xs shrink-0 whitespace-nowrap"
        >
          <FunnelSimple size={14} aria-hidden="true" />
          <span>{filterLabel}</span>
          <CaretDown size={12} aria-hidden="true" />
        </Button>
        {sourceMenuOpen ? (
          <div
            role="dialog"
            aria-label={copy.collection.sourceFilterLabel}
            className="source-filter-menu min-w-[232px] p-2 space-y-2"
            style={{ right: 0 }}
          >
            {categoryPills}
            {sourceChoicesAvailable ? (
              <div
                role="menu"
                aria-label={copy.collection.sourceFilterLabel}
                className="pt-1.5 border-t border-[color:var(--ailora-border-subtle)] space-y-0.5"
              >
                <div className="px-2 py-0.5 text-xs text-[color:var(--ailora-text-muted)]">
                  {copy.collection.sourceFilterLabel}
                </div>
                {sourceOptions.map((option) => {
                  const active = sourceFilter === option.key;
                  return (
                    <button
                      key={option.key}
                      type="button"
                      role="menuitemradio"
                      aria-checked={active}
                      aria-label={copy.collection.sourceFilterOptionAria(option.label)}
                      onClick={() => {
                        onSelectSourceFilter(option.key);
                        setSourceMenuOpen(false);
                      }}
                      className="source-filter-item"
                      data-active={active ? 'true' : undefined}
                    >
                      <span>{option.label}</span>
                      {active ? <Check size={14} aria-hidden="true" /> : null}
                    </button>
                  );
                })}
              </div>
            ) : null}
            <div className="pt-1.5 border-t border-[color:var(--ailora-border-subtle)] flex items-center justify-end gap-1">
              <button
                type="button"
                onClick={() => onSelectViewMode('grid')}
                aria-label={copy.collection.gridViewLabel}
                aria-pressed={viewMode === 'grid'}
                className="icon-btn"
                style={{
                  background: viewMode === 'grid' ? 'var(--ailora-surface-subtle)' : 'transparent',
                }}
              >
                <AnimatedLayoutGrid size={16} weight={viewMode === 'grid' ? 'fill' : 'regular'} />
              </button>
              <button
                type="button"
                onClick={() => onSelectViewMode('list')}
                aria-label={copy.collection.listViewLabel}
                aria-pressed={viewMode === 'list'}
                className="icon-btn"
                style={{
                  background: viewMode === 'list' ? 'var(--ailora-surface-subtle)' : 'transparent',
                }}
              >
                <AnimatedAlignLeft size={16} weight={viewMode === 'list' ? 'fill' : 'regular'} />
              </button>
            </div>
          </div>
        ) : null}
      </div>
      <div ref={manageMenuRef} className="relative">
        <Button
          type="button"
          size="sm"
          variant="outline"
          aria-label={copy.collection.manageCollectionAria}
          aria-haspopup="menu"
          aria-expanded={manageMenuOpen}
          onClick={() => {
            setSourceMenuOpen(false);
            setManageMenuOpen((open) => !open);
          }}
          className="h-[44px] min-h-[44px] w-[44px] rounded-full p-0 shrink-0"
        >
          <Ellipsis size={16} aria-hidden="true" />
        </Button>
        {manageMenuOpen ? (
          <div
            role="menu"
            className="source-filter-menu min-w-[168px] p-1.5 space-y-0.5"
            style={{ right: 0 }}
          >
            <button
              type="button"
              role="menuitem"
              onClick={() => {
                setManageMenuOpen(false);
                uploadInputRef.current?.click();
              }}
              className="source-filter-item"
            >
              <span className="inline-flex items-center gap-2">
                <AnimatedUpload size={15} weight="regular" />
                <span>{copy.collectionUpload}</span>
              </span>
            </button>
            <button
              type="button"
              role="menuitem"
              onClick={() => {
                setManageMenuOpen(false);
                onOpenDeviceFiles();
              }}
              className="source-filter-item"
            >
              <span className="inline-flex items-center gap-2">
                <AnimatedFolderOpen size={15} weight="regular" />
                <span>{copy.collectionDeviceFiles}</span>
              </span>
            </button>
            <button
              type="button"
              role="menuitem"
              onClick={() => {
                setManageMenuOpen(false);
                onOpenTrash();
              }}
              className="source-filter-item"
            >
              <span className="inline-flex items-center gap-2">
                <AnimatedTrash size={15} weight="regular" />
                <span>{copy.collectionTrashBtn}</span>
              </span>
              {trashCount > 0 ? (
                <span className="text-xs tabular-nums opacity-70">{trashCount}</span>
              ) : null}
            </button>
            {hasSelectableItems ? (
              <button
                type="button"
                role="menuitem"
                onClick={() => {
                  setManageMenuOpen(false);
                  onToggleSelectMode();
                }}
                className="source-filter-item"
              >
                <span className="inline-flex items-center gap-2">
                  {selectMode ? (
                    <Check size={15} weight="regular" aria-hidden="true" />
                  ) : (
                    <Square size={15} aria-hidden="true" />
                  )}
                  <span>
                    {selectMode ? copy.collectionSelectDoneBtn : copy.collectionSelectBtn}
                  </span>
                </span>
              </button>
            ) : null}
          </div>
        ) : null}
      </div>
    </>
  );
}

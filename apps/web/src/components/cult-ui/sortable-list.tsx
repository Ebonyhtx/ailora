// Official Cult UI (`cult-ui.com/r/sortable-list.json`)
// adapted to Ailora's LazyMotion `m` runtime & CSS vars (zero react-use-measure dep).
import { AnimatePresence, LayoutGroup, Reorder, m } from 'motion/react';
import { GripVertical } from 'lucide-react';
import type { ReactNode } from 'react';
import { useAiloraMotion } from '@/lib/motion-runtime.js';
import { cn } from '@/lib/utils.js';

export interface SortableEntry {
  readonly id: string;
}

export interface SortableListProps<T extends SortableEntry> {
  readonly items: readonly T[];
  readonly onReorder: (next: T[]) => void;
  readonly renderItem: (item: T, index: number) => ReactNode;
  readonly className?: string | undefined;
}

export function SortableList<T extends SortableEntry>({
  items,
  onReorder,
  renderItem,
  className,
}: SortableListProps<T>) {
  const { reduced } = useAiloraMotion();

  if (reduced) {
    return (
      <div data-slot="sortable-list" className={cn('flex flex-col gap-2', className)}>
        {items.map((item, idx) => (
          <div key={item.id}>{renderItem(item, idx)}</div>
        ))}
      </div>
    );
  }

  return (
    <LayoutGroup>
      <Reorder.Group
        axis="y"
        values={[...items]}
        onReorder={onReorder}
        data-slot="sortable-list"
        className={cn('flex flex-col gap-2 list-none m-0 p-0', className)}
      >
        <AnimatePresence initial={false}>
          {items.map((item, idx) => (
            <Reorder.Item
              key={item.id}
              value={item}
              layout
              initial={{ opacity: 0, y: 6 }}
              animate={{ opacity: 1, y: 0 }}
              exit={{ opacity: 0, y: -6 }}
              transition={{ type: 'spring', stiffness: 360, damping: 32 }}
              className="group relative flex items-center gap-1.5"
            >
              <m.span
                aria-hidden="true"
                className="inline-flex shrink-0 cursor-grab items-center text-[color:var(--ailora-text-muted)] opacity-0 transition-opacity group-hover:opacity-70 active:cursor-grabbing"
              >
                <GripVertical size={14} />
              </m.span>
              <div className="min-w-0 flex-1">{renderItem(item, idx)}</div>
            </Reorder.Item>
          ))}
        </AnimatePresence>
      </Reorder.Group>
    </LayoutGroup>
  );
}

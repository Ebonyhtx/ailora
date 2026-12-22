// Official Magic UI (`magicui.design/r/file-tree.json`)
// adapted to native accessible buttons + Motion transitions + lucide-react icons (zero Radix Accordion dep).
import {
  createContext,
  useCallback,
  useContext,
  useState,
  type ButtonHTMLAttributes,
  type ReactNode,
} from 'react';
import { AnimatePresence, m } from 'motion/react';
import { File as FileIcon, Folder as FolderIcon, FolderOpen as FolderOpenIcon } from 'lucide-react';
import { useAiloraMotion } from '@/lib/motion-runtime.js';
import { cn } from '@/lib/utils.js';

interface TreeContextValue {
  readonly selectedId: string | undefined;
  readonly expandedIds: readonly string[];
  readonly indicator: boolean;
  readonly toggleExpand: (id: string) => void;
  readonly selectItem: (id: string) => void;
}

const TreeContext = createContext<TreeContextValue | null>(null);

function useTree() {
  const ctx = useContext(TreeContext);
  if (!ctx) throw new Error('FileTree components must be used inside <Tree>.');
  return ctx;
}

export interface TreeProps {
  readonly className?: string | undefined;
  readonly selectedId?: string | undefined;
  readonly initialExpandedIds?: readonly string[] | undefined;
  readonly indicator?: boolean | undefined;
  readonly children: ReactNode;
}

export function Tree({
  className,
  selectedId: controlledSelectedId,
  initialExpandedIds = [],
  indicator = true,
  children,
}: TreeProps) {
  const [innerSelectedId, setInnerSelectedId] = useState<string | undefined>(undefined);
  const [expandedIds, setExpandedIds] = useState<string[]>([...initialExpandedIds]);
  const selectedId = controlledSelectedId ?? innerSelectedId;

  const toggleExpand = useCallback((id: string) => {
    setExpandedIds((prev) =>
      prev.includes(id) ? prev.filter((item) => item !== id) : [...prev, id],
    );
  }, []);

  const selectItem = useCallback((id: string) => {
    setInnerSelectedId(id);
  }, []);

  return (
    <TreeContext.Provider value={{ selectedId, expandedIds, indicator, toggleExpand, selectItem }}>
      <div
        role="tree"
        data-slot="file-tree"
        className={cn('flex flex-col gap-0.5 text-[13px]', className)}
      >
        {children}
      </div>
    </TreeContext.Provider>
  );
}

export function TreeIndicator({ className }: { readonly className?: string | undefined }) {
  return (
    <div
      aria-hidden="true"
      className={cn(
        'absolute left-[15px] top-1 bottom-1 w-px rounded-full bg-[color:var(--ailora-border-subtle)]',
        className,
      )}
    />
  );
}

export function Folder({
  value,
  element,
  isExpanded: controlledExpanded,
  onToggle,
  meta,
  className,
  children,
}: {
  readonly value: string;
  readonly element: ReactNode;
  readonly isExpanded?: boolean | undefined;
  readonly onToggle?: (() => void) | undefined;
  readonly meta?: ReactNode;
  readonly className?: string | undefined;
  readonly children?: ReactNode;
}) {
  const { expandedIds, toggleExpand, selectItem, selectedId, indicator } = useTree();
  const { reduced } = useAiloraMotion();
  const expanded = controlledExpanded ?? expandedIds.includes(value);
  const active = selectedId === value;

  return (
    <div role="treeitem" aria-expanded={expanded} className={cn('relative', className)}>
      <button
        type="button"
        onClick={() => {
          selectItem(value);
          if (onToggle) onToggle();
          else toggleExpand(value);
        }}
        className={cn(
          'w-full min-h-[38px] flex items-center justify-between gap-2 rounded-xl px-2.5 py-1.5 text-left border-0 cursor-pointer transition-colors duration-150',
          active
            ? 'bg-[var(--ailora-surface-subtle)] text-[color:var(--ailora-text-primary)]'
            : 'bg-transparent text-[color:var(--ailora-text-primary)] hover:bg-[var(--ailora-surface-subtle)]',
        )}
      >
        <span className="flex items-center gap-2 min-w-0">
          {expanded ? (
            <FolderOpenIcon
              size={16}
              className="shrink-0 text-[color:var(--ailora-text-secondary)]"
              aria-hidden="true"
            />
          ) : (
            <FolderIcon
              size={16}
              className="shrink-0 text-[color:var(--ailora-text-secondary)]"
              aria-hidden="true"
            />
          )}
          <span className="truncate ailora-mono text-[12.5px]">{element}</span>
        </span>
        {meta}
      </button>
      <AnimatePresence initial={false}>
        {expanded && children ? (
          <m.div
            key="subtree"
            role="group"
            initial={reduced ? { opacity: 1 } : { opacity: 0, y: -4 }}
            animate={{ opacity: 1, y: 0 }}
            exit={reduced ? { opacity: 0 } : { opacity: 0, y: -4 }}
            transition={{ duration: 0.16, ease: [0.22, 1, 0.36, 1] }}
            className="relative pl-6 pt-0.5 flex flex-col gap-0.5"
          >
            {indicator ? <TreeIndicator /> : null}
            {children}
          </m.div>
        ) : null}
      </AnimatePresence>
    </div>
  );
}

export function File({
  value,
  fileIcon,
  meta,
  className,
  children,
  onClick,
  ...props
}: {
  readonly value: string;
  readonly fileIcon?: ReactNode;
  readonly meta?: ReactNode;
} & ButtonHTMLAttributes<HTMLButtonElement>) {
  const { selectedId, selectItem } = useTree();
  const active = selectedId === value;

  return (
    <button
      type="button"
      role="treeitem"
      aria-selected={active}
      onClick={(e) => {
        selectItem(value);
        onClick?.(e);
      }}
      className={cn(
        'w-full min-h-[38px] flex items-center justify-between gap-2 rounded-xl px-2.5 py-1.5 text-left border-0 cursor-pointer transition-colors duration-150',
        active
          ? 'bg-[var(--ailora-surface-subtle)] text-[color:var(--ailora-text-primary)] font-medium'
          : 'bg-transparent text-[color:var(--ailora-text-secondary)] hover:bg-[var(--ailora-surface-subtle)] hover:text-[color:var(--ailora-text-primary)]',
        className,
      )}
      {...props}
    >
      <span className="flex items-center gap-2 min-w-0">
        {fileIcon ?? <FileIcon size={15} className="shrink-0 opacity-75" aria-hidden="true" />}
        <span className="truncate ailora-mono text-[12.5px]">{children}</span>
      </span>
      {meta}
    </button>
  );
}

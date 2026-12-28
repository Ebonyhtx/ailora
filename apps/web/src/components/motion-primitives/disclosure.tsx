// Adapted from Motion Primitives (`motion-primitives.com/c/disclosure.json`).
// Silky spring expand/collapse accordion using LazyMotion `m`.
import { createContext, useContext, useId, useState, type ReactNode, type Ref } from 'react';
import { AnimatePresence, m, type Transition } from 'motion/react';
import { useAiloraMotion } from '@/lib/motion-runtime.js';
import { cn } from '@/lib/utils.js';

interface DisclosureCtx {
  readonly open: boolean;
  readonly toggle: () => void;
  readonly panelId: string;
}

const DisclosureContext = createContext<DisclosureCtx | null>(null);

function useDisclosure() {
  const ctx = useContext(DisclosureContext);
  if (!ctx) throw new Error('Disclosure subcomponents must sit inside <Disclosure>');
  return ctx;
}

export interface DisclosureProps {
  readonly open?: boolean | undefined;
  readonly defaultOpen?: boolean | undefined;
  readonly onOpenChange?: ((open: boolean) => void) | undefined;
  readonly children: ReactNode;
  readonly className?: string | undefined;
  readonly rootRef?: Ref<HTMLDivElement> | undefined;
}

export function Disclosure({
  open: controlledOpen,
  defaultOpen = false,
  onOpenChange,
  children,
  className,
  rootRef,
}: DisclosureProps) {
  const [internalOpen, setInternalOpen] = useState(defaultOpen);
  const panelId = useId();
  const isOpen = controlledOpen ?? internalOpen;
  const toggle = () => {
    const next = !isOpen;
    if (controlledOpen === undefined) setInternalOpen(next);
    onOpenChange?.(next);
  };

  return (
    <DisclosureContext.Provider value={{ open: isOpen, toggle, panelId }}>
      <div ref={rootRef} className={cn(className)}>
        {children}
      </div>
    </DisclosureContext.Provider>
  );
}

export function DisclosureTrigger({
  children,
  className,
  'data-testid': dataTestId,
}: {
  readonly children: ReactNode | ((state: { readonly open: boolean }) => ReactNode);
  readonly className?: string | undefined;
  readonly 'data-testid'?: string | undefined;
}) {
  const { open, toggle, panelId } = useDisclosure();
  return (
    <button
      type="button"
      aria-expanded={open}
      aria-controls={panelId}
      data-testid={dataTestId}
      onClick={toggle}
      className={cn(className)}
    >
      {typeof children === 'function' ? children({ open }) : children}
    </button>
  );
}

export function DisclosureContent({
  children,
  className,
  transition,
}: {
  readonly children: ReactNode;
  readonly className?: string | undefined;
  readonly transition?: Transition | undefined;
}) {
  const { open, panelId } = useDisclosure();
  const { reduced, soft } = useAiloraMotion();

  if (reduced) {
    return open ? (
      <div id={panelId} className={cn(className)}>
        {children}
      </div>
    ) : null;
  }

  return (
    <div id={panelId} className={cn('overflow-hidden', className)}>
      <AnimatePresence initial={false}>
        {open ? (
          <m.div
            initial={{ opacity: 0, y: -4 }}
            animate={{ opacity: 1, y: 0 }}
            exit={{ opacity: 0, y: -4 }}
            transition={
              transition ?? {
                duration: soft ? 0.16 : 0.24,
                ease: [0.22, 1, 0.36, 1],
              }
            }
          >
            {children}
          </m.div>
        ) : null}
      </AnimatePresence>
    </div>
  );
}

// Official Magic UI (`magicui.design/r/morphing-text.json`)
// adapted cleanly without SVG filter bloat (uses pure CSS blur/opacity cross-morph + respects reduced motion).
import { useEffect, useState } from 'react';
import { AnimatePresence, m } from 'motion/react';
import { useAiloraMotion } from '@/lib/motion-runtime.js';
import { cn } from '@/lib/utils.js';

export interface MorphingTextProps {
  readonly texts: readonly string[];
  readonly intervalMs?: number | undefined;
  readonly className?: string | undefined;
}

export function MorphingText({ texts, intervalMs = 2600, className }: MorphingTextProps) {
  const { reduced } = useAiloraMotion();
  const [index, setIndex] = useState(0);

  useEffect(() => {
    if (reduced || texts.length <= 1) return;
    const id = window.setInterval(() => {
      setIndex((prev) => (prev + 1) % texts.length);
    }, intervalMs);
    return () => window.clearInterval(id);
  }, [intervalMs, reduced, texts.length]);

  const current = texts[index % Math.max(1, texts.length)] ?? '';

  if (reduced) {
    return (
      <span className={cn('inline-block ailora-serif font-semibold', className)}>
        {texts[0] ?? ''}
      </span>
    );
  }

  return (
    <span
      data-slot="morphing-text"
      className={cn('relative inline-flex min-h-[1.25em] items-center justify-center', className)}
    >
      <AnimatePresence mode="wait" initial={false}>
        <m.span
          key={current}
          initial={{ opacity: 0, filter: 'blur(6px)', y: 4 }}
          animate={{ opacity: 1, filter: 'blur(0px)', y: 0 }}
          exit={{ opacity: 0, filter: 'blur(6px)', y: -4 }}
          transition={{ duration: 0.42, ease: [0.22, 1, 0.36, 1] }}
          className="inline-block"
        >
          {current}
        </m.span>
      </AnimatePresence>
    </span>
  );
}

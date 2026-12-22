// Official Aceternity UI (`ui.aceternity.com/registry/text-generate-effect.json`)
// adapted to Ailora's LazyMotion `m` runtime & `useAiloraMotion()` (`full/soft/off`).
import { m } from 'motion/react';
import { useAiloraMotion } from '@/lib/motion-runtime.js';
import { cn } from '@/lib/utils.js';

export interface TextGenerateEffectProps {
  readonly words: string;
  readonly className?: string | undefined;
}

export function TextGenerateEffect({ words, className }: TextGenerateEffectProps) {
  const { reduced, intensity } = useAiloraMotion();
  if (reduced || intensity === 'off') {
    return <span className={className}>{words}</span>;
  }

  return (
    <m.span
      data-slot="text-generate-effect"
      initial={{ opacity: 0.28, filter: intensity === 'soft' ? 'blur(0px)' : 'blur(2.5px)' }}
      animate={{ opacity: 1, filter: 'blur(0px)' }}
      transition={{ duration: intensity === 'soft' ? 0.2 : 0.34, ease: [0.22, 1, 0.36, 1] }}
      className={cn('inline', className)}
    >
      {words}
    </m.span>
  );
}

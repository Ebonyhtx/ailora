import { m as motionEl } from 'motion/react';
import { useAiloraMotion } from '../../lib/motion-runtime.js';

export interface TextMorphProps {
  readonly text: string;
  readonly className?: string | undefined;
  readonly id?: string | undefined;
}

/** Smooth slide/fade/scale status text morph with a single live text node. */
export function TextMorph({ text, className = '', id }: TextMorphProps) {
  const motion = useAiloraMotion();
  if (motion.reduced) {
    return (
      <span id={id} className={`text-morph ${className}`.trim()}>
        {text}
      </span>
    );
  }
  return (
    <span id={id} className={`text-morph ${className}`.trim()}>
      <motionEl.span
        key={text}
        className="text-morph-item"
        initial={{ opacity: 0, y: 6, scale: 0.97 }}
        animate={{ opacity: 1, y: 0, scale: 1 }}
        transition={motion.spring}
      >
        {text}
      </motionEl.span>
    </span>
  );
}

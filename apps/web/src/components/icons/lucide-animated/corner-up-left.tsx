// Source: lucide-animated (https://github.com/pqoqubbw/icons, MIT License)
// Adapted minimally: Vite module (no "use client"), LazyMotion `m`, phrasing `<span>` inside <button>.
import type { Variants } from 'motion/react';
import { m as motion, useAnimation } from 'motion/react';
import type { HTMLAttributes } from 'react';
import { forwardRef, useCallback, useImperativeHandle, useRef } from 'react';

import { cn } from './utils.js';

const STRETCH_VARIANTS: Variants = {
  normal: { scaleX: 1, x: 0, opacity: 1 },
  animate: {
    scaleX: [1, 1.15, 1],
    x: [0, -2, 0],
    transition: {
      duration: 0.45,
      ease: 'easeInOut',
    },
  },
};

export interface CornerUpLeftIconHandle {
  startAnimation: () => void;
  stopAnimation: () => void;
}

interface CornerUpLeftIconProps extends HTMLAttributes<HTMLSpanElement> {
  size?: number;
}

const CornerUpLeftIcon = /*#__PURE__*/ forwardRef<CornerUpLeftIconHandle, CornerUpLeftIconProps>(
  ({ onMouseEnter, onMouseLeave, className, size = 28, ...props }, ref) => {
    const controls = useAnimation();
    const isControlledRef = useRef(false);

    useImperativeHandle(ref, () => {
      isControlledRef.current = true;
      return {
        startAnimation: () => controls.start('animate'),
        stopAnimation: () => controls.start('normal'),
      };
    });

    const handleMouseEnter = useCallback(
      (e: React.MouseEvent<HTMLSpanElement>) => {
        if (isControlledRef.current) {
          onMouseEnter?.(e);
        } else {
          controls.start('animate');
        }
      },
      [controls, onMouseEnter],
    );

    const handleMouseLeave = useCallback(
      (e: React.MouseEvent<HTMLSpanElement>) => {
        if (isControlledRef.current) {
          onMouseLeave?.(e);
        } else {
          controls.start('normal');
        }
      },
      [controls, onMouseLeave],
    );

    return (
      <span
        className={cn('la-icon inline-flex items-center justify-center leading-none', className)}
        onMouseEnter={handleMouseEnter}
        onMouseLeave={handleMouseLeave}
        {...props}
      >
        <motion.svg
          animate={controls}
          fill="none"
          height={size}
          initial="normal"
          stroke="currentColor"
          strokeLinecap="round"
          strokeLinejoin="round"
          strokeWidth="1.9"
          variants={STRETCH_VARIANTS}
          viewBox="0 0 24 24"
          width={size}
          xmlns="http://www.w3.org/2000/svg"
        >
          <path d="M20 20v-7a4 4 0 0 0-4-4H4" />
          <path d="M9 14 4 9l5-5" />
        </motion.svg>
      </span>
    );
  },
);

CornerUpLeftIcon.displayName = 'CornerUpLeftIcon';

export { CornerUpLeftIcon };

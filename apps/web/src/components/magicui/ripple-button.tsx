// Official Magic UI (`magicui.design/r/ripple-button.json`) adapted minimally for Vite + Ailora motion preferences.
import {
  forwardRef,
  useCallback,
  useEffect,
  useRef,
  useState,
  type ButtonHTMLAttributes,
  type CSSProperties,
  type MouseEvent,
} from 'react';
import { useAiloraMotion } from '@/lib/motion-runtime.js';
import { cn } from '@/lib/utils.js';

export interface RippleButtonProps extends ButtonHTMLAttributes<HTMLButtonElement> {
  readonly rippleColor?: string | undefined;
  readonly duration?: string | undefined;
}

interface RippleItem {
  readonly x: number;
  readonly y: number;
  readonly size: number;
  readonly key: number;
}

function ButtonRipple({
  ripple,
  duration,
  rippleColor,
  onDone,
}: {
  readonly ripple: RippleItem;
  readonly duration: string;
  readonly rippleColor: string;
  readonly onDone: (key: number) => void;
}) {
  useEffect(() => {
    const ms = Number.parseInt(duration, 10) || 600;
    const timeout = window.setTimeout(() => onDone(ripple.key), ms);
    return () => window.clearTimeout(timeout);
  }, [duration, onDone, ripple.key]);

  return (
    <span
      aria-hidden="true"
      className="animate-rippling pointer-events-none absolute rounded-full opacity-35"
      style={
        {
          width: `${ripple.size}px`,
          height: `${ripple.size}px`,
          top: `${ripple.y}px`,
          left: `${ripple.x}px`,
          backgroundColor: rippleColor,
          transform: 'scale(0)',
          '--duration': duration,
        } as CSSProperties
      }
    />
  );
}

export const RippleButton = forwardRef<HTMLButtonElement, RippleButtonProps>(
  (
    {
      className,
      children,
      rippleColor = 'color-mix(in srgb, var(--ailora-text-primary) 26%, transparent)',
      duration = '560ms',
      onClick,
      disabled,
      ...props
    },
    ref,
  ) => {
    const { reduced } = useAiloraMotion();
    const [ripples, setRipples] = useState<ReadonlyArray<RippleItem>>([]);
    const nextKeyRef = useRef(0);

    const removeRipple = useCallback((key: number) => {
      setRipples((prev) => prev.filter((item) => item.key !== key));
    }, []);

    const handleClick = (event: MouseEvent<HTMLButtonElement>) => {
      if (!reduced && !disabled) {
        const rect = event.currentTarget.getBoundingClientRect();
        const size = Math.max(rect.width, rect.height) * 1.15;
        const x = event.clientX - rect.left - size / 2;
        const y = event.clientY - rect.top - size / 2;
        nextKeyRef.current += 1;
        setRipples((prev) => [...prev.slice(-4), { x, y, size, key: nextKeyRef.current }]);
      }
      onClick?.(event);
    };

    return (
      <button
        ref={ref}
        disabled={disabled}
        onClick={handleClick}
        className={cn(
          'ailora-ripple-btn relative inline-flex cursor-pointer items-center justify-center gap-1.5 overflow-hidden select-none',
          className,
        )}
        {...props}
      >
        <span className="relative z-[1] inline-flex items-center justify-center gap-1.5">
          {children}
        </span>
        {!reduced ? (
          <span
            aria-hidden="true"
            className="pointer-events-none absolute inset-0 overflow-hidden rounded-[inherit]"
          >
            {ripples.map((ripple) => (
              <ButtonRipple
                key={ripple.key}
                duration={duration}
                onDone={removeRipple}
                ripple={ripple}
                rippleColor={rippleColor}
              />
            ))}
          </span>
        ) : null}
      </button>
    );
  },
);

RippleButton.displayName = 'RippleButton';

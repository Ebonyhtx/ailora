import { useCallback, type PointerEvent } from 'react';
import { useAiloraMotion } from './motion-runtime.js';

function finePointer(): boolean {
  return (
    typeof window !== 'undefined' &&
    typeof window.matchMedia === 'function' &&
    window.matchMedia('(hover:hover)')?.matches === true &&
    window.matchMedia('(pointer:fine)')?.matches === true
  );
}

/** Gentle <=3px desktop-only magnetic drift; stays exactly still in soft/off modes. */
export function useMagnetic<T extends HTMLElement>() {
  const motion = useAiloraMotion();
  const enabled = !motion.reduced && !motion.soft && finePointer();

  const onPointerMove = useCallback(
    (event: PointerEvent<T>) => {
      if (!enabled || event.pointerType === 'touch') return;
      const element = event.currentTarget;
      const rect = element.getBoundingClientRect();
      if (rect.width <= 0 || rect.height <= 0) return;
      const dx = (event.clientX - (rect.left + rect.width / 2)) / (rect.width / 2);
      const dy = (event.clientY - (rect.top + rect.height / 2)) / (rect.height / 2);
      const x = Math.max(-3, Math.min(3, dx * 2));
      const y = Math.max(-3, Math.min(3, dy * 2));
      element.style.setProperty('--magnet-x', `${x.toFixed(2)}px`);
      element.style.setProperty('--magnet-y', `${y.toFixed(2)}px`);
    },
    [enabled],
  );

  const onPointerLeave = useCallback((event: PointerEvent<T>) => {
    const element = event.currentTarget;
    element.style.setProperty('--magnet-x', '0px');
    element.style.setProperty('--magnet-y', '0px');
  }, []);

  return { enabled, onPointerMove, onPointerLeave };
}

import { useCallback, useRef, type PointerEvent } from 'react';
import { useAiloraMotion } from './motion-runtime.js';

function finePointer(): boolean {
  return (
    typeof window !== 'undefined' &&
    typeof window.matchMedia === 'function' &&
    window.matchMedia('(hover:hover)')?.matches === true &&
    window.matchMedia('(pointer:fine)')?.matches === true
  );
}

export interface TiltSpotlightOptions {
  readonly maxDegrees?: number | undefined;
}

/**
 * Subtle <=2.5deg tilt + pointer-following warm spotlight for desktop fine pointers only.
 * All motion is expressed through CSS custom properties consumed by GPU transforms/opacity.
 */
export function useTiltSpotlight<T extends HTMLElement>({
  maxDegrees = 2.5,
}: TiltSpotlightOptions = {}) {
  const motion = useAiloraMotion();
  const ref = useRef<T | null>(null);

  const onPointerMove = useCallback(
    (event: PointerEvent<T>) => {
      if (motion.reduced || event.pointerType === 'touch' || !finePointer()) return;
      const element = event.currentTarget;
      const rect = element.getBoundingClientRect();
      if (rect.width <= 0 || rect.height <= 0) return;
      const nx = Math.min(1, Math.max(0, (event.clientX - rect.left) / rect.width));
      const ny = Math.min(1, Math.max(0, (event.clientY - rect.top) / rect.height));
      const clamp = Math.min(2.5, Math.max(0, maxDegrees));
      const tiltMax = motion.soft ? Math.min(1.25, clamp) : clamp;
      element.style.setProperty('--tilt-rx', `${((0.5 - ny) * 2 * tiltMax).toFixed(2)}deg`);
      element.style.setProperty('--tilt-ry', `${((nx - 0.5) * 2 * tiltMax).toFixed(2)}deg`);
      // Keep the gradient layer static and only translate it (GPU transform, no gradient repaint).
      const tx = (nx - 0.5) * rect.width;
      const ty = (ny - 0.5) * rect.height;
      element.style.setProperty('--spot-x', `${tx.toFixed(1)}px`);
      element.style.setProperty('--spot-y', `${ty.toFixed(1)}px`);
      element.style.setProperty('--spot-o', '1');
      element.dataset['tiltActive'] = 'true';
    },
    [motion.reduced, motion.soft, maxDegrees],
  );

  const onPointerLeave = useCallback((event: PointerEvent<T>) => {
    const element = event.currentTarget;
    element.style.setProperty('--tilt-rx', '0deg');
    element.style.setProperty('--tilt-ry', '0deg');
    element.style.setProperty('--spot-x', '0px');
    element.style.setProperty('--spot-y', '0px');
    element.style.setProperty('--spot-o', '0');
    delete element.dataset['tiltActive'];
  }, []);

  return { ref, onPointerMove, onPointerLeave };
}

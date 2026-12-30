import { useCallback, useEffect, useLayoutEffect, useRef } from 'react';
import { runCalmViewTransition } from '../../lib/motion.js';

export interface UseImmersiveStageTransitionOptions {
  readonly isImmersiveAppStage: boolean;
  readonly docked: boolean;
  readonly onImmersiveStageChange?: ((immersive: boolean) => void) | undefined;
  readonly onToggleDock: () => void;
}

/**
 * Coordinates the fullscreen immersive stage root attribute (`data-immersive-stage="true"`)
 * so `::view-transition-group(root) { animation: none; }` applies strictly during fullscreen
 * app transitions (0 pointer interception) while preserving AnimatedThemeToggler's 520ms reveal.
 */
export function useImmersiveStageTransition({
  isImmersiveAppStage,
  docked,
  onImmersiveStageChange,
  onToggleDock,
}: UseImmersiveStageTransitionOptions) {
  const onImmersiveStageChangeRef = useRef(onImmersiveStageChange);
  onImmersiveStageChangeRef.current = onImmersiveStageChange;

  useEffect(() => {
    onImmersiveStageChangeRef.current?.(isImmersiveAppStage);
  }, [isImmersiveAppStage]);

  useEffect(() => () => onImmersiveStageChangeRef.current?.(false), []);

  const isImmersiveFullscreen = isImmersiveAppStage && !docked;
  const immersiveFullscreenRef = useRef(isImmersiveFullscreen);
  immersiveFullscreenRef.current = isImmersiveFullscreen;
  const immersiveTransitionLockRef = useRef(false);
  const immersiveClearRafRef = useRef<number | null>(null);

  useLayoutEffect(() => {
    const root = typeof document !== 'undefined' ? document.documentElement : null;
    if (!root) return;
    if (immersiveClearRafRef.current !== null) {
      window.cancelAnimationFrame(immersiveClearRafRef.current);
      immersiveClearRafRef.current = null;
    }
    if (isImmersiveFullscreen) {
      root.dataset.immersiveStage = 'true';
    } else if (!immersiveTransitionLockRef.current) {
      delete root.dataset.immersiveStage;
    }
  }, [isImmersiveFullscreen]);

  useLayoutEffect(() => {
    return () => {
      if (immersiveClearRafRef.current !== null) {
        window.cancelAnimationFrame(immersiveClearRafRef.current);
        immersiveClearRafRef.current = null;
      }
      immersiveTransitionLockRef.current = false;
      if (typeof document !== 'undefined') {
        delete document.documentElement.dataset.immersiveStage;
      }
    };
  }, []);

  const runScopedImmersiveTransition = useCallback((update: () => void) => {
    const root = typeof document !== 'undefined' ? document.documentElement : null;
    if (root) root.dataset.immersiveStage = 'true';
    immersiveTransitionLockRef.current = true;
    runCalmViewTransition(update, () => {
      immersiveTransitionLockRef.current = false;
      if (!immersiveFullscreenRef.current && typeof document !== 'undefined') {
        delete document.documentElement.dataset.immersiveStage;
      }
    });
  }, []);

  const handleImmersiveToggleDock = useCallback(() => {
    const root = typeof document !== 'undefined' ? document.documentElement : null;
    if (root) root.dataset.immersiveStage = 'true';
    if (docked) {
      onToggleDock();
      return;
    }
    immersiveTransitionLockRef.current = true;
    onToggleDock();
    if (typeof window !== 'undefined' && typeof window.requestAnimationFrame === 'function') {
      immersiveClearRafRef.current = window.requestAnimationFrame(() => {
        immersiveClearRafRef.current = null;
        immersiveTransitionLockRef.current = false;
        if (!immersiveFullscreenRef.current && typeof document !== 'undefined') {
          delete document.documentElement.dataset.immersiveStage;
        }
      });
    } else {
      immersiveTransitionLockRef.current = false;
      if (!immersiveFullscreenRef.current && root) {
        delete root.dataset.immersiveStage;
      }
    }
  }, [docked, onToggleDock]);

  return {
    runScopedImmersiveTransition,
    handleImmersiveToggleDock,
  };
}

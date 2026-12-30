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
  const activeTransitionTokenRef = useRef(0);
  const nextTransitionTokenRef = useRef(0);
  const immersiveClearRafRef = useRef<number | null>(null);

  const cancelPendingClearRaf = useCallback(() => {
    if (immersiveClearRafRef.current !== null && typeof window !== 'undefined') {
      window.cancelAnimationFrame(immersiveClearRafRef.current);
      immersiveClearRafRef.current = null;
    }
  }, []);

  const syncRootImmersiveStage = useCallback(() => {
    if (typeof document === 'undefined') return;
    if (immersiveFullscreenRef.current) {
      document.documentElement.dataset.immersiveStage = 'true';
    } else if (activeTransitionTokenRef.current === 0) {
      delete document.documentElement.dataset.immersiveStage;
    }
  }, []);

  const releaseTransitionToken = useCallback(
    (token: number) => {
      if (activeTransitionTokenRef.current !== token) return;
      activeTransitionTokenRef.current = 0;
      syncRootImmersiveStage();
    },
    [syncRootImmersiveStage],
  );

  useLayoutEffect(() => {
    const root = typeof document !== 'undefined' ? document.documentElement : null;
    if (!root) return;
    if (isImmersiveFullscreen) {
      if (immersiveClearRafRef.current !== null) {
        cancelPendingClearRaf();
        activeTransitionTokenRef.current = 0;
      }
      root.dataset.immersiveStage = 'true';
    } else if (activeTransitionTokenRef.current === 0) {
      delete root.dataset.immersiveStage;
    }
  }, [cancelPendingClearRaf, isImmersiveFullscreen]);

  useLayoutEffect(() => {
    return () => {
      cancelPendingClearRaf();
      activeTransitionTokenRef.current = 0;
      nextTransitionTokenRef.current += 1;
      if (typeof document !== 'undefined') {
        delete document.documentElement.dataset.immersiveStage;
      }
    };
  }, [cancelPendingClearRaf]);

  const runScopedImmersiveTransition = useCallback(
    (update: () => void) => {
      cancelPendingClearRaf();
      const token = ++nextTransitionTokenRef.current;
      activeTransitionTokenRef.current = token;
      if (typeof document !== 'undefined') {
        document.documentElement.dataset.immersiveStage = 'true';
      }
      runCalmViewTransition(update, () => {
        releaseTransitionToken(token);
      });
    },
    [cancelPendingClearRaf, releaseTransitionToken],
  );

  const handleImmersiveToggleDock = useCallback(() => {
    cancelPendingClearRaf();
    const token = ++nextTransitionTokenRef.current;
    activeTransitionTokenRef.current = token;
    if (typeof document !== 'undefined') {
      document.documentElement.dataset.immersiveStage = 'true';
    }
    try {
      onToggleDock();
    } catch (err) {
      releaseTransitionToken(token);
      throw err;
    }
    if (typeof window !== 'undefined' && typeof window.requestAnimationFrame === 'function') {
      immersiveClearRafRef.current = window.requestAnimationFrame(() => {
        immersiveClearRafRef.current = null;
        releaseTransitionToken(token);
      });
    } else {
      releaseTransitionToken(token);
    }
  }, [cancelPendingClearRaf, onToggleDock, releaseTransitionToken]);

  return {
    runScopedImmersiveTransition,
    handleImmersiveToggleDock,
  };
}

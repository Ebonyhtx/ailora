import { useEffect } from 'react';

/**
 * Tracks mobile virtual-keyboard viewport metrics via `window.visualViewport` (ADR-0114).
 * Writes `--ailora-vvh`, `--ailora-vv-top`, `--ailora-kb-inset`, and `data-keyboard-open`
 * on `document.documentElement`. Keys un-shrunk baseline heights by `window.innerWidth`
 * (keyboard-invariant across portrait phones where opening the soft keyboard shrinks
 * `innerHeight` below `innerWidth` under Android `interactive-widget=resizes-content`),
 * while also detecting iOS Safari `kbInset > 110`.
 */
export function useVisualViewport(): void {
  useEffect(() => {
    if (typeof window === 'undefined' || !window.visualViewport) return;
    const vv = window.visualViewport;
    const root = document.documentElement;
    const baselineByWidth = new Map<number, number>();

    const sync = () => {
      const widthKey = Math.round(window.innerWidth || root.clientWidth || 0);
      const layoutHeight = window.innerHeight || root.clientHeight || 0;
      const visibleHeight = Math.round(vv.height);
      const offsetTop = Math.round(vv.offsetTop);
      const activeTag = document.activeElement?.tagName ?? '';
      const inputFocused =
        activeTag === 'TEXTAREA' ||
        activeTag === 'INPUT' ||
        (document.activeElement instanceof HTMLElement && document.activeElement.isContentEditable);

      const candidateFull = Math.max(layoutHeight, visibleHeight);
      const prevBaseline = baselineByWidth.get(widthKey) ?? 0;
      if (!inputFocused || candidateFull > prevBaseline) {
        if (baselineByWidth.size > 8 && !baselineByWidth.has(widthKey)) {
          baselineByWidth.clear();
        }
        baselineByWidth.set(widthKey, Math.max(prevBaseline, candidateFull));
      }
      const baselineHeight = baselineByWidth.get(widthKey) || layoutHeight;
      const kbInset = Math.max(0, Math.round(layoutHeight - (vv.height + vv.offsetTop)));
      const resizesContentDrop = Math.max(0, Math.round(baselineHeight - visibleHeight));
      const coarse =
        typeof window.matchMedia === 'function' && window.matchMedia('(pointer: coarse)').matches;
      const keyboardOpen =
        (coarse || baselineHeight <= 900) &&
        (kbInset > 110 || (inputFocused && resizesContentDrop > 120));

      root.style.setProperty('--ailora-vvh', `${visibleHeight}px`);
      root.style.setProperty('--ailora-vv-top', `${offsetTop}px`);
      root.style.setProperty('--ailora-kb-inset', `${kbInset}px`);
      root.dataset.keyboardOpen = keyboardOpen ? 'true' : 'false';
    };

    const onOrientationChange = () => {
      baselineByWidth.clear();
      sync();
    };

    sync();
    vv.addEventListener('resize', sync);
    vv.addEventListener('scroll', sync);
    window.addEventListener('focusin', sync);
    window.addEventListener('focusout', sync);
    window.addEventListener('orientationchange', onOrientationChange);
    return () => {
      vv.removeEventListener('resize', sync);
      vv.removeEventListener('scroll', sync);
      window.removeEventListener('focusin', sync);
      window.removeEventListener('focusout', sync);
      window.removeEventListener('orientationchange', onOrientationChange);
      root.style.removeProperty('--ailora-vvh');
      root.style.removeProperty('--ailora-vv-top');
      root.style.removeProperty('--ailora-kb-inset');
      delete root.dataset.keyboardOpen;
    };
  }, []);
}

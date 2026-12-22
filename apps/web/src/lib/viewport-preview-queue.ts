import { useEffect, useRef, useState } from 'react';

// Shared staggered viewport preview queue so opening Collection with dozens of cards
// prioritizes above-the-fold items first, leaves off-screen cards as lightweight skeletons,
// and reveals visible cards orderly without stalling the main thread.
const STAGGER_MS = 110;
const waitingQueue: Array<() => void> = [];
let dispatchTimer: number | null = null;

function scheduleNextDrain() {
  if (dispatchTimer !== null || waitingQueue.length === 0) return;
  dispatchTimer = window.setTimeout(() => {
    dispatchTimer = null;
    const next = waitingQueue.shift();
    if (next) next();
    if (waitingQueue.length > 0) scheduleNextDrain();
  }, STAGGER_MS);
}

function enqueueReveal(run: () => void): () => void {
  waitingQueue.push(run);
  scheduleNextDrain();
  return () => {
    const idx = waitingQueue.indexOf(run);
    if (idx !== -1) waitingQueue.splice(idx, 1);
  };
}

export function useViewportPreviewGate(priorityIndex = 0) {
  const ref = useRef<HTMLDivElement | null>(null);
  const [inView, setInView] = useState(false);
  const [allowed, setAllowed] = useState(false);

  useEffect(() => {
    const el = ref.current;
    if (!el) return;
    if (typeof IntersectionObserver !== 'function') {
      setInView(true);
      return;
    }
    const observer = new IntersectionObserver(
      (entries) => {
        if (entries.some((entry) => entry.isIntersecting)) {
          setInView(true);
          observer.disconnect();
        }
      },
      { rootMargin: '160px 0px', threshold: 0.01 },
    );
    observer.observe(el);
    return () => observer.disconnect();
  }, []);

  useEffect(() => {
    if (!inView || allowed) return;
    // Slight deterministic order bias for initial viewport batch, then orderly queue drain
    let cancelEnqueue: (() => void) | null = null;
    const delayTimer = window.setTimeout(
      () => {
        cancelEnqueue = enqueueReveal(() => setAllowed(true));
      },
      Math.min(priorityIndex, 8) * 18,
    );
    return () => {
      window.clearTimeout(delayTimer);
      cancelEnqueue?.();
    };
  }, [allowed, inView, priorityIndex]);

  return { ref, inView, allowed };
}

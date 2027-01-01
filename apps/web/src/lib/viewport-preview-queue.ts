import { useCallback, useEffect, useRef, useState } from 'react';

/**
 * Staggered + bounded near-viewport preview concurrency controller for Collection grid cards
 * (ADR-0118 + ADR-0124 WS6).
 *
 * Prioritizes above-the-fold cards via `IntersectionObserver`, staggers reveals (`STAGGER_MS`)
 * so navigation never stalls the first paint frame, caps simultaneous in-flight cover loads at
 * `MAX_CONCURRENT_COVER_LOADS` (4) so large grids never saturate WAN links, and releases slots
 * promptly once a cover settles (or after a failsafe timeout / unmount).
 */
export const MAX_CONCURRENT_COVER_LOADS = 4;
const STAGGER_MS = 110;
const SLOT_FAILSAFE_RELEASE_MS = 8000;

interface QueueEntry {
  readonly token: symbol;
  readonly priority: number;
  readonly grant: () => void;
}

const inFlightTokens = new Set<symbol>();
const failsafeTimers = new Map<symbol, number>();
const waitingQueue: QueueEntry[] = [];
let dispatchTimer: number | null = null;

function clearFailsafeTimer(token: symbol): void {
  const handle = failsafeTimers.get(token);
  if (handle !== undefined) {
    window.clearTimeout(handle);
    failsafeTimers.delete(token);
  }
}

function scheduleNextDrain(): void {
  if (
    dispatchTimer !== null ||
    waitingQueue.length === 0 ||
    inFlightTokens.size >= MAX_CONCURRENT_COVER_LOADS
  ) {
    return;
  }
  dispatchTimer = window.setTimeout(() => {
    dispatchTimer = null;
    if (inFlightTokens.size < MAX_CONCURRENT_COVER_LOADS && waitingQueue.length > 0) {
      const next = waitingQueue.shift();
      if (next) {
        inFlightTokens.add(next.token);
        const handle = window.setTimeout(() => {
          releasePreviewSlot(next.token);
        }, SLOT_FAILSAFE_RELEASE_MS);
        failsafeTimers.set(next.token, handle);
        next.grant();
      }
    }
    if (waitingQueue.length > 0 && inFlightTokens.size < MAX_CONCURRENT_COVER_LOADS) {
      scheduleNextDrain();
    }
  }, STAGGER_MS);
}

function requestPreviewSlot(token: symbol, priority: number, grant: () => void): () => void {
  if (inFlightTokens.has(token)) {
    return () => releasePreviewSlot(token);
  }
  const existingIdx = waitingQueue.findIndex((entry) => entry.token === token);
  if (existingIdx !== -1) {
    waitingQueue.splice(existingIdx, 1);
  }
  const insertAt = waitingQueue.findIndex((entry) => entry.priority > priority);
  const entry: QueueEntry = { token, priority, grant };
  if (insertAt === -1) waitingQueue.push(entry);
  else waitingQueue.splice(insertAt, 0, entry);
  scheduleNextDrain();
  return () => {
    const idx = waitingQueue.findIndex((item) => item.token === token);
    if (idx !== -1) waitingQueue.splice(idx, 1);
    releasePreviewSlot(token);
  };
}

function releasePreviewSlot(token: symbol): void {
  clearFailsafeTimer(token);
  if (!inFlightTokens.delete(token)) return;
  scheduleNextDrain();
}

export function getActivePreviewLoadCount(): number {
  return inFlightTokens.size;
}

export function getQueuedPreviewLoadCount(): number {
  return waitingQueue.length;
}

export function resetViewportPreviewQueue(): void {
  if (dispatchTimer !== null) {
    window.clearTimeout(dispatchTimer);
    dispatchTimer = null;
  }
  for (const handle of failsafeTimers.values()) {
    window.clearTimeout(handle);
  }
  failsafeTimers.clear();
  inFlightTokens.clear();
  waitingQueue.length = 0;
}

export function useViewportPreviewGate(priorityIndex = 0) {
  const ref = useRef<HTMLDivElement | null>(null);
  const tokenRef = useRef<symbol | null>(null);
  if (tokenRef.current === null) {
    tokenRef.current = Symbol('preview-slot');
  }
  const grantedRef = useRef(false);
  const [inView, setInView] = useState(false);
  const [allowed, setAllowed] = useState(false);

  const markSettled = useCallback(() => {
    if (tokenRef.current) {
      releasePreviewSlot(tokenRef.current);
    }
  }, []);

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
    const token = tokenRef.current;
    if (!inView || grantedRef.current || !token) return;
    let active = true;
    const cancel = requestPreviewSlot(token, priorityIndex, () => {
      if (!active) {
        releasePreviewSlot(token);
        return;
      }
      grantedRef.current = true;
      setAllowed(true);
    });
    return () => {
      active = false;
      if (!grantedRef.current) {
        cancel();
      }
    };
  }, [inView, priorityIndex]);

  useEffect(
    () => () => {
      if (tokenRef.current) {
        const idx = waitingQueue.findIndex((item) => item.token === tokenRef.current);
        if (idx !== -1) waitingQueue.splice(idx, 1);
        releasePreviewSlot(tokenRef.current);
      }
    },
    [],
  );

  return { ref, inView, allowed, markSettled };
}

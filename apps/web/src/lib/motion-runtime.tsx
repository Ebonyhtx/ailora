import { createContext, useContext, useEffect, useMemo, useState, type ReactNode } from 'react';
import { LazyMotion, MotionConfig, type Transition } from 'motion/react';
import { MOTION_EASE_TUPLES, MOTION_SECONDS } from './motion.js';
import { applyMotionIntensity, prefersReducedMotion } from './theme.js';
import type { MotionIntensity } from './types.js';

// Motion 15 keeps layout projection out of `domAnimation`; `domLayout` = animation + layout
// (without drag) so `layoutId` indicators stay spring-driven while remaining a lazy chunk.
const loadMotionFeatures = () => import('./motion-features.js').then((module) => module.default);

export interface AiloraMotionValue {
  readonly intensity: MotionIntensity;
  readonly reduced: boolean;
  readonly soft: boolean;
  readonly duration: number;
  readonly fast: number;
  readonly distance: number;
  readonly spring: Transition;
}

const FULL_SPRING: Transition = { type: 'spring', stiffness: 460, damping: 38, mass: 0.75 };
const SOFT_TRANSITION: Transition = {
  duration: MOTION_SECONDS.fast,
  ease: MOTION_EASE_TUPLES.calm,
};
const NONE_TRANSITION: Transition = { duration: 0 };

function systemPrefersReducedMotion(): boolean {
  return (
    typeof window !== 'undefined' &&
    typeof window.matchMedia === 'function' &&
    window.matchMedia('(prefers-reduced-motion: reduce)')?.matches === true
  );
}

function buildMotionValue(intensity: MotionIntensity, systemReduced: boolean): AiloraMotionValue {
  const reduced = intensity === 'off' || systemReduced;
  const soft = intensity === 'soft' && !reduced;
  return {
    intensity,
    reduced,
    soft,
    duration: reduced ? 0 : soft ? MOTION_SECONDS.fast : MOTION_SECONDS.base,
    fast: reduced ? 0 : soft ? MOTION_SECONDS.micro : MOTION_SECONDS.fast,
    distance: soft ? 4 : 8,
    spring: reduced ? NONE_TRANSITION : soft ? SOFT_TRANSITION : FULL_SPRING,
  };
}

const MotionContext = createContext<AiloraMotionValue | null>(null);

export function AiloraMotionProvider({
  intensity,
  children,
}: {
  readonly intensity: MotionIntensity;
  readonly children: ReactNode;
}) {
  const [systemReduced, setSystemReduced] = useState<boolean>(() => systemPrefersReducedMotion());

  useEffect(() => {
    if (typeof window.matchMedia !== 'function') return;
    const mq = window.matchMedia('(prefers-reduced-motion: reduce)');
    if (!mq) return;
    const onChange = () => setSystemReduced(mq.matches === true);
    setSystemReduced(mq.matches === true);
    mq.addEventListener?.('change', onChange);
    return () => mq.removeEventListener?.('change', onChange);
  }, []);

  useEffect(() => {
    applyMotionIntensity(intensity);
  }, [intensity]);

  const value = useMemo(
    () => buildMotionValue(intensity, systemReduced),
    [intensity, systemReduced],
  );

  return (
    <MotionContext.Provider value={value}>
      <MotionConfig reducedMotion={value.reduced ? 'always' : 'user'}>
        <LazyMotion features={loadMotionFeatures}>{children}</LazyMotion>
      </MotionConfig>
    </MotionContext.Provider>
  );
}

export function useAiloraMotion(): AiloraMotionValue {
  const context = useContext(MotionContext);
  const fallback = useMemo(() => buildMotionValue('full', prefersReducedMotion()), []);
  return context ?? fallback;
}

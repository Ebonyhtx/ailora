import { m } from 'motion/react';
import type { PresenceState, ProgressState } from '@ailora/protocol';
import { MOTION_EASE_TUPLES } from '../../lib/motion.js';
import { useAiloraMotion } from '../../lib/motion-runtime.js';

export type SoundRibbonState =
  'idle' | 'listening' | 'thinking' | 'working' | 'checking' | 'wait' | 'done';

type RibbonPaths = readonly [string, string, string];

// Every state and stroke shares the exact same `M + 3×C` command arity (20 numeric tokens)
// so Motion's complex-value mixer interpolates every transition instead of snapping/truncating.
export const RIBBON_PATHS: Readonly<Record<SoundRibbonState, RibbonPaths>> = {
  idle: [
    'M 2 10 C 24 10 40 10 46 10 C 62 10 78 10 90 10 C 106 10 118 10 130 10',
    'M 2 10 C 26 9.7 42 10.3 46 10 C 64 9.7 80 10.3 90 10 C 108 9.7 120 10 130 10',
    'M 2 10 C 28 10.3 44 9.7 46 10 C 66 10.3 82 9.7 90 10 C 110 10.3 122 10 130 10',
  ],
  listening: [
    'M 2 10 C 14 2 26 18 46 10 C 62 2 76 18 90 10 C 104 4 118 15 130 10',
    'M 2 10 C 16 17 30 4 46 10 C 64 17 78 4 90 10 C 106 16 120 5 130 10',
    'M 2 10 C 18 6 34 14 46 10 C 66 6 80 14 90 10 C 108 6 122 13 130 10',
  ],
  thinking: [
    'M 2 10 C 20 7 34 13 46 10 C 62 7 78 13 90 10 C 106 7 118 12 130 10',
    'M 2 10 C 22 13 36 7 46 10 C 64 13 80 7 90 10 C 108 13 120 8 130 10',
    'M 2 10 C 18 9 34 11 46 10 C 64 9 80 11 90 10 C 108 9 122 10.5 130 10',
  ],
  working: [
    'M 2 10 C 12 2 26 18 46 10 C 62 2 76 18 90 10 C 104 2 120 17 130 10',
    'M 2 10 C 14 17 30 3 46 10 C 64 17 78 3 90 10 C 106 17 122 4 130 10',
    'M 2 10 C 16 5 32 15 46 10 C 64 5 80 15 90 10 C 108 5 122 14 130 10',
  ],
  checking: [
    'M 2 10 C 16 5 30 15 46 10 C 66 5 80 15 90 10 C 106 6 120 14 130 10',
    'M 2 10 C 18 15 32 5 46 10 C 68 15 82 5 90 10 C 108 14 122 6 130 10',
    'M 2 10 C 20 8 34 12 46 10 C 70 8 84 12 90 10 C 110 9 122 11 130 10',
  ],
  wait: [
    'M 2 10 C 22 9 34 11 46 10 C 64 9 78 11 90 10 C 106 9 120 11 130 10',
    'M 2 10 C 24 10.4 38 9.6 46 10 C 66 10.4 80 9.6 90 10 C 108 10.4 122 9.7 130 10',
    'M 2 10 C 26 10.2 40 9.8 46 10 C 68 10.2 82 9.8 90 10 C 110 10.2 124 10 130 10',
  ],
  done: [
    'M 2 10 C 18 10 32 10 46 10 C 64 10 78 10 90 10 C 108 10 122 10 130 10',
    'M 2 10 C 20 9.8 34 10.2 46 10 C 66 9.8 80 10.2 90 10 C 110 9.8 122 10 130 10',
    'M 2 10 C 22 10.1 38 9.9 46 10 C 68 10.1 82 9.9 90 10 C 112 10.1 124 10 130 10',
  ],
};

export function resolveRibbonState(input: {
  readonly recording?: boolean | undefined;
  readonly presence?: PresenceState | undefined;
  readonly progress?: ProgressState | undefined;
}): SoundRibbonState {
  if (input.recording) return 'listening';
  switch (input.progress) {
    case 'working':
      return 'working';
    case 'checking':
      return 'checking';
    case 'awaiting_user':
    case 'needs_attention':
      return 'wait';
    default:
      break;
  }
  switch (input.presence) {
    case 'listening':
      return 'listening';
    case 'thinking':
      return 'thinking';
    case 'working':
      return 'working';
    case 'wait':
      return 'wait';
    case 'done':
      return 'done';
    default:
      return 'idle';
  }
}

export interface SoundRibbonProps {
  readonly state?: SoundRibbonState | undefined;
  readonly variant?: 'dock' | 'caption' | undefined;
  readonly className?: string | undefined;
}

/**
 * Flowing ribbon wave rendered as pure inline SVG (no raster, no noisy gradients).
 * Idle/done settle into a quiet hairline; active thinking/listening/working/checking paths
 * morph smoothly via Motion and a short dash travels along the primary stroke.
 */
export function SoundRibbon({
  state = 'idle',
  variant = 'dock',
  className = '',
}: SoundRibbonProps) {
  const { reduced, soft, fast } = useAiloraMotion();
  const paths = RIBBON_PATHS[state];
  const morphTransition = reduced
    ? { duration: 0 }
    : { duration: soft ? 0.22 : 0.44, ease: MOTION_EASE_TUPLES.calm };

  return (
    <svg
      className={`sound-ribbon sound-ribbon-${variant} ${className}`.trim()}
      data-state={state}
      data-variant={variant}
      data-reduced={reduced ? 'true' : 'false'}
      data-soft={soft ? 'true' : 'false'}
      viewBox="0 0 132 20"
      preserveAspectRatio="xMidYMid meet"
      aria-hidden="true"
      focusable="false"
    >
      <m.path
        className="sound-ribbon-line sound-ribbon-line-a"
        d={paths[0]}
        animate={{ d: paths[0] }}
        transition={morphTransition}
        fill="none"
        stroke="var(--ailora-accent-seal)"
        strokeWidth="1.35"
        strokeLinecap="round"
        vectorEffect="non-scaling-stroke"
      />
      <m.path
        className="sound-ribbon-line sound-ribbon-line-b"
        d={paths[1]}
        animate={{ d: paths[1] }}
        transition={{ ...morphTransition, delay: reduced ? 0 : fast * 0.12 }}
        fill="none"
        stroke="var(--ailora-accent-indigo)"
        strokeWidth="1"
        strokeLinecap="round"
        vectorEffect="non-scaling-stroke"
      />
      <m.path
        className="sound-ribbon-line sound-ribbon-line-c"
        d={paths[2]}
        animate={{ d: paths[2] }}
        transition={{ ...morphTransition, delay: reduced ? 0 : fast * 0.2 }}
        fill="none"
        stroke="var(--ailora-accent-sage)"
        strokeWidth="0.85"
        strokeLinecap="round"
        vectorEffect="non-scaling-stroke"
      />
      <m.path
        className="sound-ribbon-stream"
        d={paths[0]}
        animate={{ d: paths[0] }}
        transition={morphTransition}
        fill="none"
        stroke="var(--ailora-accent-seal)"
        strokeWidth="1.7"
        strokeLinecap="round"
        strokeDasharray="12 120"
        pathLength="132"
        vectorEffect="non-scaling-stroke"
      />
    </svg>
  );
}

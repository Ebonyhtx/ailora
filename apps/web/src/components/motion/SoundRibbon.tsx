import type { PresenceState, ProgressState } from '@ailora/protocol';
import { useAiloraMotion } from '../../lib/motion-runtime.js';

export type SoundRibbonState =
  'idle' | 'listening' | 'thinking' | 'working' | 'checking' | 'wait' | 'done';

export interface SoundBarSpec {
  readonly x: number;
  readonly height: number;
  readonly delayMs: number;
}

/**
 * Wispr Flow-inspired streaming waveform capsule:
 *   - Unformed dotted audio pulses glide IN from the left edge into the rounded capsule
 *   - 9 integer-snapped vertical equalizer bars breathe smoothly inside the capsule
 *   - A clean continuous polished ribbon glides OUT to the right edge
 * Zero fake gibberish text; 100% GPU `transform` + `opacity` choreography.
 */
export const SOUND_BAR_SPECS: Readonly<Record<SoundRibbonState, readonly SoundBarSpec[]>> = {
  idle: [
    { x: 2, height: 3, delayMs: 0 },
    { x: 10, height: 3, delayMs: 0 },
    { x: 18, height: 3, delayMs: 0 },
    { x: 26, height: 3, delayMs: 0 },
    { x: 34, height: 3, delayMs: 0 },
    { x: 42, height: 3, delayMs: 0 },
    { x: 50, height: 3, delayMs: 0 },
    { x: 58, height: 3, delayMs: 0 },
    { x: 66, height: 3, delayMs: 0 },
  ],
  listening: [
    { x: 2, height: 6, delayMs: 0 },
    { x: 10, height: 11, delayMs: 90 },
    { x: 18, height: 16, delayMs: 180 },
    { x: 26, height: 12, delayMs: 60 },
    { x: 34, height: 18, delayMs: 220 },
    { x: 42, height: 13, delayMs: 130 },
    { x: 50, height: 16, delayMs: 270 },
    { x: 58, height: 10, delayMs: 150 },
    { x: 66, height: 6, delayMs: 40 },
  ],
  thinking: [
    { x: 2, height: 5, delayMs: 0 },
    { x: 10, height: 8, delayMs: 120 },
    { x: 18, height: 12, delayMs: 240 },
    { x: 26, height: 15, delayMs: 360 },
    { x: 34, height: 16, delayMs: 480 },
    { x: 42, height: 14, delayMs: 600 },
    { x: 50, height: 11, delayMs: 720 },
    { x: 58, height: 8, delayMs: 840 },
    { x: 66, height: 5, delayMs: 960 },
  ],
  working: [
    { x: 2, height: 7, delayMs: 0 },
    { x: 10, height: 14, delayMs: 140 },
    { x: 18, height: 10, delayMs: 280 },
    { x: 26, height: 17, delayMs: 70 },
    { x: 34, height: 12, delayMs: 210 },
    { x: 42, height: 17, delayMs: 350 },
    { x: 50, height: 10, delayMs: 110 },
    { x: 58, height: 14, delayMs: 250 },
    { x: 66, height: 7, delayMs: 390 },
  ],
  checking: [
    { x: 2, height: 5, delayMs: 0 },
    { x: 10, height: 10, delayMs: 110 },
    { x: 18, height: 14, delayMs: 220 },
    { x: 26, height: 10, delayMs: 330 },
    { x: 34, height: 15, delayMs: 440 },
    { x: 42, height: 10, delayMs: 330 },
    { x: 50, height: 14, delayMs: 220 },
    { x: 58, height: 10, delayMs: 110 },
    { x: 66, height: 5, delayMs: 0 },
  ],
  wait: [
    { x: 2, height: 4, delayMs: 0 },
    { x: 10, height: 6, delayMs: 180 },
    { x: 18, height: 8, delayMs: 360 },
    { x: 26, height: 10, delayMs: 540 },
    { x: 34, height: 12, delayMs: 720 },
    { x: 42, height: 10, delayMs: 540 },
    { x: 50, height: 8, delayMs: 360 },
    { x: 58, height: 6, delayMs: 180 },
    { x: 66, height: 4, delayMs: 0 },
  ],
  done: [
    { x: 2, height: 4, delayMs: 0 },
    { x: 10, height: 4, delayMs: 0 },
    { x: 18, height: 4, delayMs: 0 },
    { x: 26, height: 4, delayMs: 0 },
    { x: 34, height: 4, delayMs: 0 },
    { x: 42, height: 4, delayMs: 0 },
    { x: 50, height: 4, delayMs: 0 },
    { x: 58, height: 4, delayMs: 0 },
    { x: 66, height: 4, delayMs: 0 },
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

export function SoundRibbon({
  state = 'idle',
  variant = 'dock',
  className = '',
}: SoundRibbonProps) {
  const { reduced, soft } = useAiloraMotion();
  const allBars = SOUND_BAR_SPECS[state];
  const bars = variant === 'caption' ? allBars.slice(1, 8) : allBars;
  const viewBox = variant === 'caption' ? '8 0 56 20' : '0 0 72 20';
  const showFlow = variant === 'dock' && state !== 'idle' && state !== 'done';

  const waveSvg = (
    <svg
      className={`sound-ribbon sound-ribbon-${variant} ${showFlow ? '' : className}`.trim()}
      data-state={state}
      data-variant={variant}
      data-reduced={reduced ? 'true' : 'false'}
      data-soft={soft ? 'true' : 'false'}
      viewBox={viewBox}
      preserveAspectRatio="xMidYMid meet"
      shapeRendering="geometricPrecision"
      aria-hidden="true"
      focusable="false"
    >
      {bars.map((bar, idx) => (
        <rect
          key={bar.x}
          className={`sound-bar sound-bar-${idx}`}
          x={bar.x}
          y={(20 - bar.height) / 2}
          width={3.6}
          height={bar.height}
          rx={1.8}
          style={
            reduced
              ? undefined
              : ({
                  animationDelay: `${bar.delayMs}ms`,
                } as React.CSSProperties)
          }
        />
      ))}
    </svg>
  );

  if (variant !== 'dock') {
    return waveSvg;
  }

  const streamBars = Array.from({ length: 24 }, (_, idx) => idx);
  const active = state !== 'idle' && state !== 'done';

  return (
    <span
      className={`wispr-stream-shell ${className}`.trim()}
      data-state={state}
      data-active={active ? 'true' : 'false'}
      data-reduced={reduced ? 'true' : 'false'}
      data-soft={soft ? 'true' : 'false'}
      aria-hidden="true"
    >
      <span className="wispr-stream-crest" />
      <span className="wispr-stream-viewport">
        {streamBars.map((idx) => {
          const amp = 0.42 + (Math.sin(idx * 1.45) + 1) * 0.29 + (Math.cos(idx * 2.3) + 1) * 0.14;
          return (
            <span
              key={idx}
              className="wispr-stream-bar"
              style={
                {
                  '--wispr-i': idx,
                  '--wispr-amp': amp.toFixed(2),
                  animationDelay: `${-(idx * (soft ? 160 : 120))}ms`,
                } as React.CSSProperties
              }
            />
          );
        })}
      </span>
    </span>
  );
}

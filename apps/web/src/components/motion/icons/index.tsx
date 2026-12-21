import { useEffect, useRef, useState, type CSSProperties } from 'react';
import { useAiloraMotion } from '../../../lib/motion-runtime.js';

export type MotionIconWeight = 'regular' | 'duotone' | 'fill';

export interface MotionIconProps {
  readonly size?: number;
  readonly weight?: MotionIconWeight | undefined;
  readonly className?: string | undefined;
  readonly active?: boolean | undefined;
  readonly recording?: boolean | undefined;
  readonly 'aria-hidden'?: boolean | 'true' | 'false' | undefined;
}

interface GlyphProps extends MotionIconProps {
  readonly children: React.ReactNode;
  readonly name: string;
}

/** 256-grid part-level icon shell. Rest state matches Phosphor's geometry; parts animate on press. */
function MotionGlyph({
  size = 18,
  weight = 'regular',
  className = '',
  active = false,
  name,
  children,
  ...rest
}: GlyphProps) {
  const motion = useAiloraMotion();
  const [pulse, setPulse] = useState(false);
  const timerRef = useRef<number | null>(null);

  useEffect(
    () => () => {
      if (timerRef.current !== null) window.clearTimeout(timerRef.current);
    },
    [],
  );

  const trigger = () => {
    if (motion.reduced) return;
    if (timerRef.current !== null) window.clearTimeout(timerRef.current);
    if (pulse) {
      setPulse(false);
      window.requestAnimationFrame(() => setPulse(true));
    } else {
      setPulse(true);
    }
    timerRef.current = window.setTimeout(() => setPulse(false), 760);
  };

  return (
    <span
      className={`motion-icon motion-icon-${name} ${className}`.trim()}
      data-motion-icon={name}
      data-pulse={pulse ? 'true' : 'false'}
      data-motion-state={motion.reduced ? 'off' : 'on'}
      data-active={active ? 'true' : 'false'}
      data-weight={weight}
      data-recording={rest.recording ? 'true' : 'false'}
      style={{ width: size, height: size, '--mi-size': `${size}px` } as CSSProperties}
      onPointerDown={trigger}
      aria-hidden={rest['aria-hidden'] ?? true}
    >
      <svg
        viewBox="0 0 256 256"
        width={size}
        height={size}
        fill="none"
        stroke="currentColor"
        strokeWidth={weight === 'fill' ? 14 : 18}
        strokeLinecap="round"
        strokeLinejoin="round"
        focusable="false"
        aria-hidden="true"
      >
        {children}
      </svg>
    </span>
  );
}

function fillProps(weight: MotionIconWeight | undefined) {
  return weight === 'fill'
    ? ({ fill: 'currentColor', fillOpacity: 1 } as const)
    : weight === 'duotone'
      ? ({ fill: 'currentColor', fillOpacity: 0.18 } as const)
      : {};
}

export function AnimatedTrash(props: MotionIconProps) {
  return (
    <MotionGlyph {...props} name="trash">
      <g className="mi-part mi-trash-body">
        <path d="M64 76l11 128a16 16 0 0 0 16 14h74a16 16 0 0 0 16-14l11-128" />
        <path d="M108 112v72M148 112v72" opacity="0.72" />
      </g>
      <g className="mi-part mi-trash-lid">
        <path d="M38 76h180" />
        <path d="M100 76V48a12 12 0 0 1 12-12h24a12 12 0 0 1 12 12v28" />
      </g>
    </MotionGlyph>
  );
}

export function AnimatedBookmark(props: MotionIconProps) {
  return (
    <MotionGlyph {...props} name="bookmark">
      <g className="mi-part mi-stamp">
        <path
          d="M68 40a12 12 0 0 1 12-12h96a12 12 0 0 1 12 12v172a8 8 0 0 1-12.8 6.4L128 176l-47.2 42.4A8 8 0 0 1 68 212z"
          {...fillProps(props.weight)}
        />
        {props.weight === 'fill' ? (
          <path
            d="M92 140l24 24 48-52"
            stroke="var(--ailora-surface-paper, #fff)"
            strokeWidth="16"
          />
        ) : null}
      </g>
    </MotionGlyph>
  );
}

export function AnimatedGearSix(props: MotionIconProps) {
  return (
    <MotionGlyph {...props} name="gear-six">
      <g className="mi-part mi-gear">
        <path
          d="M128 40l17 17h25l7 24 22 12-6 25 6 25-22 12-7 24h-25l-17 17-17-17h-25l-7-24-22-12 6-25-6-25 22-12 7-24h25z"
          {...fillProps(props.weight)}
        />
        <circle cx="128" cy="128" r="28" />
      </g>
    </MotionGlyph>
  );
}

export function AnimatedMagnifyingGlass(props: MotionIconProps) {
  return (
    <MotionGlyph {...props} name="magnifying-glass">
      <g className="mi-part mi-lens">
        <circle cx="110" cy="110" r="62" {...fillProps(props.weight)} />
        <path className="mi-lens-glint" d="M84 110a26 26 0 0 1 26-26" opacity="0.55" />
      </g>
      <path className="mi-part mi-handle" d="M156 156l54 54" />
    </MotionGlyph>
  );
}

export function AnimatedCompass(props: MotionIconProps) {
  const fillWeight = props.weight === 'fill';
  const cutout = 'var(--ailora-surface-paper, #fff)';
  return (
    <MotionGlyph {...props} name="compass">
      <circle cx="128" cy="128" r="88" {...fillProps(props.weight)} />
      <g className="mi-part mi-needle">
        <path
          d="M128 68l20 40-20 80-20-80z"
          fill={fillWeight ? cutout : 'currentColor'}
          stroke={fillWeight ? 'none' : undefined}
        />
        <path
          d="M128 188l-20-40h40z"
          opacity="0.35"
          fill={fillWeight ? cutout : undefined}
          stroke={fillWeight ? 'none' : undefined}
        />
      </g>
      <circle cx="128" cy="128" r="8" fill={fillWeight ? cutout : 'currentColor'} stroke="none" />
    </MotionGlyph>
  );
}

export function AnimatedChatCircle(props: MotionIconProps) {
  const dotFill = props.weight === 'fill' ? 'var(--ailora-surface-paper, #fff)' : 'currentColor';
  return (
    <MotionGlyph {...props} name="chat-circle">
      <g className="mi-part mi-chat">
        <path
          d="M128 32a96 96 0 0 0-82 146l-12 36 40-12A96 96 0 1 0 128 32z"
          {...fillProps(props.weight)}
        />
        <circle cx="92" cy="128" r="10" fill={dotFill} stroke="none" />
        <circle cx="128" cy="128" r="10" fill={dotFill} stroke="none" />
        <circle cx="164" cy="128" r="10" fill={dotFill} stroke="none" />
      </g>
    </MotionGlyph>
  );
}

export function AnimatedArrowUp(props: MotionIconProps) {
  return (
    <MotionGlyph {...props} name="arrow-up">
      <circle className="mi-part mi-ripple" cx="128" cy="128" r="86" opacity="0" />
      <g className="mi-part mi-arrow">
        <path d="M128 208V48" />
        <path d="M72 104l56-56 56 56" />
      </g>
    </MotionGlyph>
  );
}

export function AnimatedMicrophone({ recording = false, ...props }: MotionIconProps) {
  return (
    <MotionGlyph {...props} name="microphone" recording={recording}>
      <g className="mi-part mi-mic-head">
        <rect
          x="92"
          y="28"
          width="72"
          height="128"
          rx="36"
          {...fillProps(recording ? 'fill' : props.weight)}
        />
      </g>
      <path
        className="mi-part mi-mic-stand"
        d="M64 120v8a64 64 0 0 0 128 0v-8M128 192v36M96 228h64"
      />
      {recording ? (
        <g className="mi-part mi-mic-waves" strokeWidth="12">
          <path d="M44 104v48" />
          <path d="M212 104v48" />
          <path d="M24 118v20" opacity="0.7" />
          <path d="M232 118v20" opacity="0.7" />
        </g>
      ) : null}
    </MotionGlyph>
  );
}

export function AnimatedLock(props: MotionIconProps) {
  const cutout = 'var(--ailora-surface-paper, #fff)';
  const fillWeight = props.weight === 'fill';
  return (
    <MotionGlyph {...props} name="lock">
      <g className="mi-part mi-lock-shackle">
        <path d="M88 116V86a40 40 0 0 1 80 0v30" />
      </g>
      <rect
        className="mi-part mi-lock-body"
        x="54"
        y="112"
        width="148"
        height="108"
        rx="22"
        {...fillProps(props.weight)}
      />
      <circle cx="128" cy="158" r="12" fill={fillWeight ? cutout : 'currentColor'} stroke="none" />
      <path d="M128 166v24" strokeWidth="14" stroke={fillWeight ? cutout : undefined} />
    </MotionGlyph>
  );
}

export function AnimatedEye(props: MotionIconProps) {
  const cutout = 'var(--ailora-surface-paper, #fff)';
  const fillWeight = props.weight === 'fill';
  return (
    <MotionGlyph {...props} name="eye">
      <path
        className="mi-part mi-eye-outline"
        d="M32 128s38-72 96-72 96 72 96 72-38 72-96 72S32 128 32 128z"
        {...fillProps(props.weight)}
      />
      <circle
        className="mi-part mi-eye-pupil"
        cx="128"
        cy="128"
        r="34"
        fill={fillWeight ? cutout : 'currentColor'}
        stroke="none"
      />
      <circle cx="140" cy="116" r="8" fill={fillWeight ? 'currentColor' : cutout} stroke="none" />
    </MotionGlyph>
  );
}

export function AnimatedPlus(props: MotionIconProps) {
  return (
    <MotionGlyph {...props} name="plus">
      <g className="mi-part mi-plus">
        <path d="M128 48v160M48 128h160" />
      </g>
    </MotionGlyph>
  );
}

export function AnimatedX(props: MotionIconProps) {
  return (
    <MotionGlyph {...props} name="x">
      <g className="mi-part mi-x">
        <path d="M64 64l128 128M192 64L64 192" />
      </g>
    </MotionGlyph>
  );
}

export function AnimatedSparkle(props: MotionIconProps) {
  return (
    <MotionGlyph {...props} name="sparkle">
      <path
        className="mi-part mi-spark mi-spark-main"
        d="M128 24l20 62 62 20-62 20-20 62-20-62-62-20 62-20z"
        {...fillProps(props.weight)}
      />
      <path
        className="mi-part mi-spark mi-spark-a"
        d="M200 156l8 24 24 8-24 8-8 24-8-24-24-8 24-8z"
        fill="currentColor"
        stroke="none"
      />
      <path
        className="mi-part mi-spark mi-spark-b"
        d="M54 178l6 18 18 6-18 6-6 18-6-18-18-6 18-6z"
        fill="currentColor"
        stroke="none"
      />
    </MotionGlyph>
  );
}

export function AnimatedCheck(props: MotionIconProps) {
  return (
    <MotionGlyph {...props} name="check">
      <g className="mi-part mi-check">
        <path
          className="mi-check-draw"
          pathLength={1}
          strokeDasharray="1"
          strokeDashoffset={0}
          d="M44 136l48 48 120-128"
          strokeWidth={props.weight === 'fill' ? 22 : 18}
        />
      </g>
    </MotionGlyph>
  );
}

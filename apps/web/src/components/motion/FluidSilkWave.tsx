import { useEffect, useRef, useState, type RefObject } from 'react';
import { useAiloraMotion } from '../../lib/motion-runtime.js';
import { EMPTY_VOICE_AUDIO_LEVEL, type VoiceAudioLevelFrame } from '../../lib/voice-capture.js';

export type FluidSilkWaveState = 'listening' | 'polishing' | 'paused' | 'idle';

export interface FluidSilkWaveProps {
  readonly audioLevelRef?: RefObject<VoiceAudioLevelFrame> | undefined;
  readonly state: FluidSilkWaveState;
  readonly className?: string | undefined;
}

interface RibbonPalette {
  readonly primary: string;
  readonly secondary: string;
  readonly tertiary: string;
}

const FALLBACK_PALETTE: RibbonPalette = {
  primary: '#c2412d',
  secondary: '#175948',
  tertiary: '#5c5c57',
};

const RIBBON_SPECS = [
  {
    bandIndex: 0 as const,
    freq: Math.PI * 3.1,
    speed: 2.35,
    phaseOffset: 0,
    lineWidth: 1.75,
    alpha: 0.82,
    ampScale: 1.0,
    colorKey: 'primary' as const,
  },
  {
    bandIndex: 1 as const,
    freq: Math.PI * 4.3,
    speed: -1.78,
    phaseOffset: 1.4,
    lineWidth: 1.35,
    alpha: 0.52,
    ampScale: 0.78,
    colorKey: 'secondary' as const,
  },
  {
    bandIndex: 2 as const,
    freq: Math.PI * 5.6,
    speed: 1.32,
    phaseOffset: 2.7,
    lineWidth: 1.05,
    alpha: 0.34,
    ampScale: 0.58,
    colorKey: 'tertiary' as const,
  },
] as const;

function readThemeRibbonPalette(): RibbonPalette {
  if (typeof document === 'undefined' || typeof window === 'undefined') {
    return FALLBACK_PALETTE;
  }
  try {
    const cs = window.getComputedStyle(document.documentElement);
    const primary =
      cs.getPropertyValue('--ailora-accent-seal').trim() ||
      cs.getPropertyValue('--ailora-coral').trim() ||
      FALLBACK_PALETTE.primary;
    const secondary = cs.getPropertyValue('--ailora-accent').trim() || FALLBACK_PALETTE.secondary;
    const tertiary = cs.getPropertyValue('--ailora-text-muted').trim() || FALLBACK_PALETTE.tertiary;
    return { primary, secondary, tertiary };
  } catch {
    return FALLBACK_PALETTE;
  }
}

/**
 * Compact 26px borderless HTML5 `<canvas>` Fluid Silk Voice Wave (ADR-0117).
 * Renders 3 translucent layered sine ribbons driven directly by real PCM RMS + 3-band
 * envelopes via `audioLevelRef` inside a `requestAnimationFrame` loop with zero 60fps
 * React re-renders, tapered cleanly to 0 at both ends by `Math.sin(normX * Math.PI)`.
 */
export function FluidSilkWave({ audioLevelRef, state, className = '' }: FluidSilkWaveProps) {
  const { reduced, soft } = useAiloraMotion();
  const hostRef = useRef<HTMLDivElement | null>(null);
  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  const stateRef = useRef<FluidSilkWaveState>(state);
  stateRef.current = state;
  const softRef = useRef<boolean>(soft);
  softRef.current = soft;
  const redrawStaticRef = useRef<(() => void) | null>(null);
  const [fallbackHairline, setFallbackHairline] = useState(false);

  useEffect(() => {
    redrawStaticRef.current?.();
  }, [state]);

  useEffect(() => {
    const canvas = canvasRef.current;
    const host = hostRef.current;
    if (!canvas || !host) return;

    let ctx: CanvasRenderingContext2D | null = null;
    try {
      ctx = canvas.getContext('2d');
    } catch {
      ctx = null;
    }

    if (!ctx) {
      setFallbackHairline(true);
      return;
    }
    setFallbackHairline(false);

    let palette = readThemeRibbonPalette();
    let cssWidth = Math.max(96, Math.round(host.getBoundingClientRect().width) || 180);
    let cssHeight = Math.max(
      24,
      Math.min(28, Math.round(host.getBoundingClientRect().height) || 26),
    );
    let dpr = Math.min(2, typeof window !== 'undefined' ? window.devicePixelRatio || 1 : 1);

    const syncCanvasSize = () => {
      const rect = host.getBoundingClientRect();
      const nextW = Math.max(96, Math.round(rect.width) || 180);
      const nextH = Math.max(24, Math.min(28, Math.round(rect.height) || 26));
      const nextDpr = Math.min(2, window.devicePixelRatio || 1);
      const targetW = Math.round(nextW * nextDpr);
      const targetH = Math.round(nextH * nextDpr);
      if (
        canvas.width !== targetW ||
        canvas.height !== targetH ||
        nextW !== cssWidth ||
        nextH !== cssHeight ||
        nextDpr !== dpr
      ) {
        cssWidth = nextW;
        cssHeight = nextH;
        dpr = nextDpr;
        canvas.width = targetW;
        canvas.height = targetH;
      }
    };
    syncCanvasSize();

    const isMotionOff = () => reduced || document.documentElement.dataset.motion === 'off';

    const drawStaticHairline = () => {
      if (!ctx) return;
      ctx.save();
      ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
      ctx.clearRect(0, 0, cssWidth, cssHeight);
      const midY = cssHeight / 2;
      const steps = 40;
      const strokeColor =
        stateRef.current === 'polishing'
          ? palette.secondary
          : stateRef.current === 'paused'
            ? palette.tertiary
            : palette.primary;
      ctx.beginPath();
      for (let i = 0; i <= steps; i += 1) {
        const normX = i / steps;
        const x = normX * cssWidth;
        const taper = Math.sin(normX * Math.PI);
        const gentle = stateRef.current === 'listening' ? 2.2 : 1.0;
        const y = midY + taper * gentle * Math.sin(normX * Math.PI * 3);
        if (i === 0) ctx.moveTo(x, y);
        else ctx.lineTo(x, y);
      }
      ctx.strokeStyle = strokeColor;
      ctx.globalAlpha = stateRef.current === 'paused' ? 0.36 : 0.62;
      ctx.lineWidth = 1.5;
      ctx.lineCap = 'round';
      ctx.stroke();
      ctx.restore();
    };

    const resizeObserver =
      typeof ResizeObserver === 'function'
        ? new ResizeObserver(() => {
            syncCanvasSize();
            if (isMotionOff()) drawStaticHairline();
          })
        : null;
    resizeObserver?.observe(host);

    const themeObserver =
      typeof MutationObserver === 'function'
        ? new MutationObserver(() => {
            palette = readThemeRibbonPalette();
            if (isMotionOff()) drawStaticHairline();
          })
        : null;
    themeObserver?.observe(document.documentElement, {
      attributes: true,
      attributeFilter: ['data-theme', 'data-motion'],
    });

    if (isMotionOff()) {
      redrawStaticRef.current = drawStaticHairline;
      drawStaticHairline();
      return () => {
        redrawStaticRef.current = null;
        resizeObserver?.disconnect();
        themeObserver?.disconnect();
      };
    }
    redrawStaticRef.current = null;

    const smoothedAmps = [0.1, 0.08, 0.06];
    let phase = 0;
    let lastTs = 0;
    let rafId = 0;
    let disposed = false;

    const renderFrame = (ts: number) => {
      if (disposed || !ctx) return;
      const dt = lastTs > 0 ? Math.min(0.05, Math.max(0.008, (ts - lastTs) / 1000)) : 0.016;
      lastTs = ts;

      const curState = stateRef.current;
      const isSoft = softRef.current;
      const speedMul =
        (curState === 'polishing' ? 0.55 : curState === 'paused' ? 0.25 : 1.0) *
        (isSoft ? 0.68 : 1.0);
      phase += dt * 2.1 * speedMul;

      const frame = audioLevelRef?.current ?? EMPTY_VOICE_AUDIO_LEVEL;
      const maxAmp = cssHeight * 0.42;
      const midY = cssHeight / 2;
      const steps = Math.max(44, Math.min(84, Math.round(cssWidth / 4)));

      ctx.save();
      ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
      ctx.clearRect(0, 0, cssWidth, cssHeight);

      for (let r = RIBBON_SPECS.length - 1; r >= 0; r -= 1) {
        const spec = RIBBON_SPECS[r]!;
        let targetAmp: number;
        if (curState === 'listening') {
          const bandEnergy = frame.bands[spec.bandIndex] ?? 0;
          const combined = Math.min(1, frame.level * 0.45 + bandEnergy * 0.72);
          targetAmp = (0.12 + combined * 0.88) * spec.ampScale;
        } else if (curState === 'polishing') {
          const breath = 0.16 + 0.06 * Math.sin(phase * 0.9 + spec.phaseOffset);
          targetAmp = breath * spec.ampScale;
        } else if (curState === 'paused') {
          targetAmp = 0.05 * spec.ampScale;
        } else {
          targetAmp = 0;
        }

        if (isSoft) {
          targetAmp *= 0.75;
        }

        const prevAmp = smoothedAmps[r] ?? 0;
        const lerp = targetAmp > prevAmp ? 0.24 : 0.12;
        const ampNorm = prevAmp + (targetAmp - prevAmp) * lerp;
        smoothedAmps[r] = ampNorm;

        const ampPx = ampNorm * maxAmp;
        const localPhase = phase * spec.speed + spec.phaseOffset;

        ctx.beginPath();
        for (let i = 0; i <= steps; i += 1) {
          const normX = i / steps;
          const x = normX * cssWidth;
          // Exact zero-taper at both horizontal ends via sin(normX * PI).
          const taper = Math.sin(normX * Math.PI);
          const harmonic =
            Math.sin(normX * spec.freq + localPhase) * 0.72 +
            Math.sin(normX * spec.freq * 1.85 - localPhase * 0.62) * 0.28;
          const y = midY + taper * ampPx * harmonic;
          if (i === 0) ctx.moveTo(x, y);
          else ctx.lineTo(x, y);
        }

        ctx.strokeStyle = palette[spec.colorKey];
        ctx.globalAlpha =
          curState === 'paused'
            ? spec.alpha * 0.45
            : curState === 'polishing'
              ? spec.alpha * 0.72
              : spec.alpha;
        ctx.lineWidth = spec.lineWidth;
        ctx.lineCap = 'round';
        ctx.lineJoin = 'round';
        ctx.stroke();
      }

      ctx.restore();
      rafId = window.requestAnimationFrame(renderFrame);
    };

    rafId = window.requestAnimationFrame(renderFrame);

    return () => {
      disposed = true;
      if (rafId) window.cancelAnimationFrame(rafId);
      resizeObserver?.disconnect();
      themeObserver?.disconnect();
    };
  }, [audioLevelRef, reduced]);

  return (
    <div
      ref={hostRef}
      className={`fluid-silk-wave ${className}`.trim()}
      data-testid="fluid-silk-wave"
      data-state={state}
      data-reduced={reduced ? 'true' : 'false'}
      data-soft={soft ? 'true' : 'false'}
      data-fallback={fallbackHairline ? 'hairline' : 'canvas'}
      aria-hidden="true"
    >
      <canvas ref={canvasRef} className="fluid-silk-wave-canvas" />
      {fallbackHairline ? <span className="fluid-silk-wave-hairline" /> : null}
    </div>
  );
}

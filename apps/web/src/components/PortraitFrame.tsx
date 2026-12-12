import { useEffect, useRef, useState } from 'react';
import { Bot, Cat, CircleDot, Moon, Sparkles } from 'lucide-react';
import type { PresenceState } from '@ailora/protocol';
import { prefersReducedMotion } from '../lib/theme.js';
import type { PresetAvatarId } from '../lib/types.js';

export function PresetGlyph({ presetId, size }: { presetId: PresetAvatarId; size: number }) {
  switch (presetId) {
    case 'cat':
      return <Cat size={size} aria-hidden="true" />;
    case 'fox':
      return <Sparkles size={size} aria-hidden="true" />;
    case 'moon':
      return <Moon size={size} aria-hidden="true" />;
    case 'bot':
      return <Bot size={size} aria-hidden="true" />;
    case 'orb':
      return <CircleDot size={size} aria-hidden="true" />;
    default:
      return null;
  }
}

const VALID_VIDEO_STATES = new Set<PresenceState>([
  'idle',
  'listening',
  'working',
  'wait',
  'quiet',
  'done',
]);

export interface CompanionVisualProps {
  readonly presence: PresenceState;
  readonly liveVideoEnabled: boolean;
  readonly presetId?: PresetAvatarId | undefined;
  readonly sizePx: number;
  readonly alt?: string | undefined;
  readonly className?: string | undefined;
}

/**
 * Shared living companion portrait media renderer (subtle video loop with graceful reduced-motion
 * poster fallback or custom preset glyph).
 */
export function CompanionVisual({
  presence,
  liveVideoEnabled,
  presetId = 'companion',
  sizePx,
  alt = 'Companion visual',
  className = '',
}: CompanionVisualProps) {
  const videoRef = useRef<HTMLVideoElement | null>(null);
  const [reduced, setReduced] = useState<boolean>(() => prefersReducedMotion());
  const [pageHidden, setPageHidden] = useState<boolean>(() =>
    typeof document !== 'undefined' ? document.visibilityState === 'hidden' : false,
  );

  const safeState = VALID_VIDEO_STATES.has(presence) ? presence : 'idle';
  const posterSrc = `/assets/companion/ailora-${safeState}-poster.jpg`;
  const videoSrc = `/assets/companion/ailora-${safeState}.mp4`;
  const playVideo = liveVideoEnabled && !reduced && !pageHidden && presetId === 'companion';

  useEffect(() => {
    const onVisibility = () => setPageHidden(document.visibilityState === 'hidden');
    document.addEventListener('visibilitychange', onVisibility);
    const mq =
      typeof window.matchMedia === 'function'
        ? window.matchMedia('(prefers-reduced-motion: reduce)')
        : null;
    const onMq = () => setReduced(mq?.matches ?? false);
    mq?.addEventListener('change', onMq);

    return () => {
      document.removeEventListener('visibilitychange', onVisibility);
      mq?.removeEventListener('change', onMq);
    };
  }, []);

  useEffect(() => {
    const el = videoRef.current;
    if (!el) return;
    el.defaultMuted = true;
    el.muted = true;
    el.setAttribute('muted', '');
    el.setAttribute('autoplay', '');
    if (playVideo) {
      void el.play().catch(() => {
        // Ignore browser autoplay policies gracefully
      });
    } else {
      el.pause();
    }
  }, [playVideo, videoSrc]);

  if (presetId !== 'companion') {
    return (
      <span
        className={`companion-portrait-media flex h-full w-full items-center justify-center ${className}`}
        style={{
          background: 'var(--ailora-surface-paper)',
          color: 'var(--ailora-accent-seal)',
        }}
      >
        <PresetGlyph presetId={presetId} size={Math.round(sizePx * 0.48)} />
      </span>
    );
  }

  if (playVideo) {
    return (
      <video
        ref={videoRef}
        key={videoSrc}
        src={videoSrc}
        poster={posterSrc}
        autoPlay
        muted
        loop
        playsInline
        preload="auto"
        onCanPlay={(e) => {
          if (e.currentTarget.paused) {
            void e.currentTarget.play().catch(() => undefined);
          }
        }}
        className={`companion-portrait-media h-full w-full object-cover ${className}`}
      />
    );
  }

  return (
    <img
      src={posterSrc}
      alt={alt}
      width={sizePx}
      height={sizePx}
      className={`companion-portrait-media h-full w-full object-cover ${className}`}
    />
  );
}

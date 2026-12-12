import { useEffect, useRef, useState } from 'react';
import type { PresenceState } from '@ailora/protocol';
import { prefersReducedMotion } from '../lib/theme.js';
import type { CharacterAvatarConfig, PresetAvatarId } from '../lib/types.js';

const VALID_VIDEO_STATES = new Set<PresenceState>([
  'idle',
  'listening',
  'thinking',
  'working',
  'wait',
  'quiet',
  'done',
]);

function resolveCustomAvatarUrl(relPath: string | undefined): string | null {
  if (!relPath) return null;
  if (relPath.startsWith('library/avatars/')) {
    const rest = relPath.slice('library/avatars/'.length);
    const parts = rest.split('/');
    if (parts.length === 2 && parts[0] && parts[1]) {
      return `/api/character/avatar/${encodeURIComponent(parts[0])}/${encodeURIComponent(parts[1])}`;
    }
  }
  if (relPath.startsWith('assets/')) {
    return `/${relPath}`;
  }
  return null;
}

export interface CompanionVisualProps {
  readonly presence: PresenceState;
  readonly liveVideoEnabled: boolean;
  readonly presetId?: PresetAvatarId | undefined;
  readonly avatarConfig?: CharacterAvatarConfig | undefined;
  readonly sizePx: number;
  readonly alt?: string | undefined;
  readonly className?: string | undefined;
}

/**
 * Shared 7-state living companion portrait media renderer (bundled multi-state loop videos,
 * generated/uploaded custom avatar packs via Avatar Skill, with graceful reduced-motion poster fallback).
 */
export function CompanionVisual({
  presence,
  liveVideoEnabled,
  avatarConfig,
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
  const customStateMedia =
    avatarConfig?.kind === 'custom_file'
      ? (avatarConfig.states?.[safeState] ?? avatarConfig.states?.idle)
      : undefined;

  const customPosterUrl = resolveCustomAvatarUrl(
    customStateMedia?.poster_image ??
      (avatarConfig?.kind === 'custom_file' ? avatarConfig.file_path : undefined),
  );
  const customVideoUrl = resolveCustomAvatarUrl(customStateMedia?.loop_video);

  const posterSrc = customPosterUrl ?? `/assets/companion/ailora-${safeState}-poster.jpg`;
  const videoSrc =
    avatarConfig?.kind === 'custom_file'
      ? customVideoUrl
      : `/assets/companion/ailora-${safeState}.mp4`;
  const playVideo = Boolean(videoSrc) && liveVideoEnabled && !reduced && !pageHidden;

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

  if (playVideo && videoSrc) {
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
        className={`companion-portrait-media h-full w-full ${className}`}
      />
    );
  }

  return (
    <img
      src={posterSrc}
      alt={alt}
      width={sizePx}
      height={sizePx}
      className={`companion-portrait-media h-full w-full ${className}`}
    />
  );
}

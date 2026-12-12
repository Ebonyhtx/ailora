import { useEffect, useRef, useState } from 'react';
import { Pencil } from 'lucide-react';
import type { PresenceState } from '@ailora/protocol';
import { prefersReducedMotion } from '../lib/theme.js';

export interface PortraitFrameProps {
  readonly presence: PresenceState;
  readonly statusLabel: string;
  readonly editWhisperTooltip: string;
  readonly liveVideoEnabled: boolean;
  readonly compact?: boolean | undefined;
  readonly onOpenFolio: () => void;
  readonly onWhisperEdit: () => void;
}

const VALID_VIDEO_STATES = new Set<PresenceState>([
  'idle',
  'listening',
  'working',
  'wait',
  'quiet',
  'done',
]);

export function PortraitFrame({
  presence,
  statusLabel,
  editWhisperTooltip,
  liveVideoEnabled,
  compact = false,
  onOpenFolio,
  onWhisperEdit,
}: PortraitFrameProps) {
  const videoRef = useRef<HTMLVideoElement | null>(null);
  const [reduced, setReduced] = useState<boolean>(() => prefersReducedMotion());
  const [pageHidden, setPageHidden] = useState<boolean>(() =>
    typeof document !== 'undefined' ? document.visibilityState === 'hidden' : false,
  );

  const safeState = VALID_VIDEO_STATES.has(presence) ? presence : 'idle';
  const posterSrc = `/assets/companion/ailora-${safeState}-poster.jpg`;
  const videoSrc = `/assets/companion/ailora-${safeState}.mp4`;
  const playVideo = liveVideoEnabled && !reduced && !pageHidden;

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
    if (playVideo) {
      void el.play().catch(() => {
        // Ignore autoplay policy denials gracefully
      });
    } else {
      el.pause();
    }
  }, [playVideo, videoSrc]);

  if (compact) {
    return (
      <button
        type="button"
        className="ailora-hit flex items-center gap-2 rounded-xl border-0 bg-transparent p-1 text-left cursor-pointer"
        onClick={onOpenFolio}
        aria-label={`Ailora · ${statusLabel}`}
      >
        <span className="portrait-frame portrait-frame-compact">
          <img
            src={posterSrc}
            alt="Ailora companion portrait"
            className="portrait-media"
            width={32}
            height={32}
          />
        </span>
      </button>
    );
  }

  return (
    <div id="deskPortrait" className="desk-portrait-margin">
      <div className="portrait-frame">
        <button
          type="button"
          onClick={onOpenFolio}
          aria-label={`Ailora · ${statusLabel}`}
          className="h-full w-full overflow-hidden rounded-[14px] border-0 bg-transparent p-0 cursor-pointer block"
        >
          {playVideo ? (
            <video
              ref={videoRef}
              key={videoSrc}
              src={videoSrc}
              poster={posterSrc}
              muted
              loop
              playsInline
              className="portrait-media"
            />
          ) : (
            <img
              src={posterSrc}
              alt="Ailora companion portrait"
              className="portrait-media"
              width={78}
              height={78}
            />
          )}
        </button>
        <button
          type="button"
          className="portrait-edit-pen"
          title={editWhisperTooltip}
          aria-label={editWhisperTooltip}
          onClick={onWhisperEdit}
        >
          <span className="portrait-edit-badge">
            <Pencil size={12} aria-hidden="true" />
          </span>
        </button>
      </div>
      <span
        className="ailora-serif text-xs tracking-wide"
        style={{ color: 'var(--ailora-text-muted)' }}
      >
        {statusLabel}
      </span>
    </div>
  );
}

import { useEffect, useRef, useState } from 'react';
import { Bot, Cat, CircleDot, Moon, Pencil, Sparkles } from 'lucide-react';
import type { PresenceState } from '@ailora/protocol';
import { prefersReducedMotion } from '../lib/theme.js';
import type { PresetAvatarId } from '../lib/types.js';

export interface PortraitFrameProps {
  readonly presence: PresenceState;
  readonly statusLabel: string;
  readonly editWhisperTooltip: string;
  readonly liveVideoEnabled: boolean;
  readonly presetId?: PresetAvatarId | undefined;
  readonly displayName?: string | undefined;
  readonly compact?: boolean | undefined;
  readonly onOpenFolio: () => void;
  readonly onWhisperEdit: () => void;
}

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

export function PortraitFrame({
  presence,
  statusLabel,
  editWhisperTooltip,
  liveVideoEnabled,
  presetId = 'companion',
  displayName = 'Ailora',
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
        aria-label={`${displayName} · ${statusLabel}`}
      >
        <span className="portrait-frame portrait-frame-compact flex items-center justify-center">
          {presetId !== 'companion' ? (
            <PresetGlyph presetId={presetId} size={18} />
          ) : (
            <img
              src={posterSrc}
              alt="Ailora companion portrait"
              className="portrait-media"
              width={32}
              height={32}
            />
          )}
        </span>
      </button>
    );
  }

  return (
    <div id="deskPortrait" className="desk-portrait-margin" data-preset={presetId}>
      <div className="portrait-frame">
        <button
          type="button"
          onClick={onOpenFolio}
          aria-label={`${displayName} · ${statusLabel}`}
          className="h-full w-full overflow-hidden rounded-[14px] border-0 bg-transparent p-0 cursor-pointer flex items-center justify-center"
        >
          {presetId !== 'companion' ? (
            <span
              className="flex h-full w-full items-center justify-center rounded-[14px]"
              style={{
                background: 'var(--ailora-surface-paper)',
                color: 'var(--ailora-accent-seal)',
              }}
            >
              <PresetGlyph presetId={presetId} size={34} />
            </span>
          ) : playVideo ? (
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

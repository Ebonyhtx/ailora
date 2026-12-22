import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { PresenceState, ProgressState } from '@ailora/protocol';
import { COMPANION_SKIN_PREVIEW_SRC, useCompanionSkin } from '../lib/companion-skin.js';
import { useAiloraMotion } from '../lib/motion-runtime.js';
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

type WorkPhase = 'normal' | 'working_enter' | 'working_loop' | 'working_exit' | 'greeting';

interface VideoSlot {
  readonly src: string | null;
  readonly poster: string;
  readonly loop: boolean;
}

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
  readonly progress?: ProgressState | undefined;
  readonly liveVideoEnabled: boolean;
  readonly playGreetingOnce?: boolean | undefined;
  readonly presetId?: PresetAvatarId | undefined;
  readonly avatarConfig?: CharacterAvatarConfig | undefined;
  readonly sizePx: number;
  readonly alt?: string | undefined;
  readonly className?: string | undefined;
}

/**
 * Shared living companion portrait media renderer.
 * Uses a permanently mounted dual-buffer video stack with GPU opacity crossfading,
 * a 3-stage `working` choreography, `checking` / `needs_attention` / one-shot `greeting` loops,
 * and optional static monochrome ink portrait skins.
 */
export function CompanionVisual({
  presence,
  progress = 'idle',
  liveVideoEnabled,
  playGreetingOnce = false,
  avatarConfig,
  sizePx,
  alt = 'Ailora',
  className = '',
}: CompanionVisualProps) {
  const skin = useCompanionSkin();
  const videoRefs = useRef<[HTMLVideoElement | null, HTMLVideoElement | null]>([null, null]);
  const motionPreference = useAiloraMotion();
  // Track only the OS preference here; app-level motion intensity is applied via motionPreference.
  const [systemReduced, setSystemReduced] = useState<boolean>(
    () =>
      typeof window !== 'undefined' &&
      typeof window.matchMedia === 'function' &&
      window.matchMedia('(prefers-reduced-motion: reduce)').matches,
  );
  const reduced = systemReduced || motionPreference.reduced;
  const [pageHidden, setPageHidden] = useState<boolean>(() =>
    typeof document !== 'undefined' ? document.visibilityState === 'hidden' : false,
  );

  const safeState = VALID_VIDEO_STATES.has(presence) ? presence : 'idle';
  const isDefaultCompanion = avatarConfig?.kind !== 'custom_file';
  const usesStaticInkSkin = isDefaultCompanion && skin !== 'classic';

  const [phase, setPhase] = useState<WorkPhase>(() => {
    if (!isDefaultCompanion || skin !== 'classic') return 'normal';
    if (safeState === 'working') return 'working_enter';
    if (
      playGreetingOnce &&
      liveVideoEnabled &&
      !reduced &&
      safeState === 'idle' &&
      progress === 'idle'
    ) {
      return 'greeting';
    }
    return 'normal';
  });
  const [exitTarget, setExitTarget] = useState<PresenceState>('idle');
  const [failedLoopClip, setFailedLoopClip] = useState(false);
  const [failedExtraClips, setFailedExtraClips] = useState<ReadonlySet<string>>(() => new Set());

  const phaseRef = useRef<WorkPhase>(phase);
  phaseRef.current = phase;

  useEffect(() => {
    if (!isDefaultCompanion || usesStaticInkSkin) {
      setPhase('normal');
      return;
    }
    if (safeState === 'working') {
      setPhase((prev) => (prev === 'working_loop' ? 'working_loop' : 'working_enter'));
      return;
    }
    setExitTarget(safeState);
    setPhase((prev) => {
      if (prev === 'working_enter' || prev === 'working_loop' || prev === 'working_exit') {
        return 'working_exit';
      }
      if (prev === 'greeting' && safeState === 'idle' && progress === 'idle') {
        return 'greeting';
      }
      return 'normal';
    });
  }, [isDefaultCompanion, progress, safeState, usesStaticInkSkin]);

  const customStateMedia =
    avatarConfig?.kind === 'custom_file'
      ? (avatarConfig.states?.[safeState] ?? avatarConfig.states?.idle)
      : undefined;

  const customPosterUrl = resolveCustomAvatarUrl(
    customStateMedia?.poster_image ??
      (avatarConfig?.kind === 'custom_file' ? avatarConfig.file_path : undefined),
  );
  const customVideoUrl = resolveCustomAvatarUrl(customStateMedia?.loop_video);

  const desiredClip = useMemo<VideoSlot>(() => {
    if (!isDefaultCompanion) {
      return {
        src: customVideoUrl,
        poster: customPosterUrl ?? `/assets/companion/ailora-${safeState}-poster.jpg`,
        loop: true,
      };
    }
    if (usesStaticInkSkin) {
      return {
        src: null,
        poster: COMPANION_SKIN_PREVIEW_SRC[skin],
        loop: false,
      };
    }
    if (phase === 'working_enter') {
      return {
        src: '/assets/companion/ailora-working.mp4',
        poster: '/assets/companion/ailora-working-poster.jpg',
        loop: false,
      };
    }
    if (phase === 'working_loop') {
      return {
        src: failedLoopClip
          ? '/assets/companion/ailora-working.mp4'
          : '/assets/companion/ailora-working-loop.mp4',
        poster: '/assets/companion/ailora-working-poster.jpg',
        loop: true,
      };
    }
    if (phase === 'working_exit') {
      return {
        src: '/assets/companion/ailora-working-exit.mp4',
        poster: `/assets/companion/ailora-${exitTarget}-poster.jpg`,
        loop: false,
      };
    }
    if (phase === 'greeting' && liveVideoEnabled && !reduced && !failedExtraClips.has('greeting')) {
      return {
        src: '/assets/companion/ailora-greeting.mp4',
        poster: '/assets/companion/ailora-idle-poster.jpg',
        loop: false,
      };
    }
    if (progress === 'checking' && !failedExtraClips.has('checking')) {
      return {
        src: '/assets/companion/ailora-checking.mp4',
        poster: '/assets/companion/ailora-thinking-poster.jpg',
        loop: true,
      };
    }
    if (progress === 'needs_attention' && !failedExtraClips.has('attention')) {
      return {
        src: '/assets/companion/ailora-attention.mp4',
        poster: '/assets/companion/ailora-wait-poster.jpg',
        loop: true,
      };
    }
    return {
      src: `/assets/companion/ailora-${safeState}.mp4`,
      poster: `/assets/companion/ailora-${safeState}-poster.jpg`,
      loop: true,
    };
  }, [
    customPosterUrl,
    customVideoUrl,
    exitTarget,
    failedExtraClips,
    failedLoopClip,
    isDefaultCompanion,
    liveVideoEnabled,
    phase,
    progress,
    reduced,
    safeState,
    skin,
    usesStaticInkSkin,
  ]);

  const playVideo = Boolean(desiredClip.src) && liveVideoEnabled && !reduced && !pageHidden;

  const [slots, setSlots] = useState<[VideoSlot, VideoSlot]>(() => [
    desiredClip,
    { src: null, poster: desiredClip.poster, loop: true },
  ]);
  const [activeSlot, setActiveSlot] = useState<0 | 1>(0);

  const activeSlotRef = useRef<0 | 1>(activeSlot);
  activeSlotRef.current = activeSlot;
  const slotsRef = useRef(slots);
  slotsRef.current = slots;
  const pendingSlotRef = useRef<0 | 1 | null>(null);
  const swapTimerRef = useRef<number | null>(null);
  const pauseTimerRef = useRef<number | null>(null);
  const playVideoRef = useRef(playVideo);
  playVideoRef.current = playVideo;

  const commitSlotSwap = useCallback((slotIdx: 0 | 1) => {
    if (swapTimerRef.current !== null) {
      window.clearTimeout(swapTimerRef.current);
      swapTimerRef.current = null;
    }
    if (pendingSlotRef.current !== slotIdx) return;
    pendingSlotRef.current = null;

    const prevSlotIdx: 0 | 1 = slotIdx === 0 ? 1 : 0;
    const nextEl = videoRefs.current[slotIdx];
    const targetClip = slotsRef.current[slotIdx];
    if (nextEl && playVideoRef.current) {
      nextEl.defaultMuted = true;
      nextEl.muted = true;
      nextEl.loop = targetClip.loop;
      try {
        nextEl.currentTime = 0;
      } catch {
        // Ignore seek failures before metadata readiness
      }
      void nextEl.play().catch(() => undefined);
    }

    setActiveSlot(slotIdx);

    if (pauseTimerRef.current !== null) {
      window.clearTimeout(pauseTimerRef.current);
    }
    pauseTimerRef.current = window.setTimeout(() => {
      pauseTimerRef.current = null;
      const oldEl = videoRefs.current[prevSlotIdx];
      if (oldEl && activeSlotRef.current !== prevSlotIdx) {
        oldEl.pause();
      }
    }, 350);
  }, []);

  useEffect(() => {
    const onVisibility = () => setPageHidden(document.visibilityState === 'hidden');
    document.addEventListener('visibilitychange', onVisibility);
    const mq =
      typeof window.matchMedia === 'function'
        ? window.matchMedia('(prefers-reduced-motion: reduce)')
        : null;
    const onMq = () => setSystemReduced(mq?.matches ?? false);
    mq?.addEventListener('change', onMq);

    return () => {
      document.removeEventListener('visibilitychange', onVisibility);
      mq?.removeEventListener('change', onMq);
      if (swapTimerRef.current !== null) window.clearTimeout(swapTimerRef.current);
      if (pauseTimerRef.current !== null) window.clearTimeout(pauseTimerRef.current);
    };
  }, []);

  // Load new clips into the standby buffer slot, then crossfade cleanly when ready
  useEffect(() => {
    if (!playVideo || !desiredClip.src) {
      videoRefs.current.forEach((el) => el?.pause());
      return;
    }

    const curIdx = activeSlotRef.current;
    const curSlot = slotsRef.current[curIdx];
    if (curSlot.src === desiredClip.src && curSlot.loop === desiredClip.loop) {
      const curEl = videoRefs.current[curIdx];
      if (curEl) {
        curEl.defaultMuted = true;
        curEl.muted = true;
        curEl.loop = desiredClip.loop;
        if (curEl.paused) {
          void curEl.play().catch(() => undefined);
        }
      }
      pendingSlotRef.current = null;
      return;
    }

    const nextIdx: 0 | 1 = curIdx === 0 ? 1 : 0;
    const queuedSlot = slotsRef.current[nextIdx];
    const nextEl = videoRefs.current[nextIdx];

    if (
      pendingSlotRef.current === nextIdx &&
      queuedSlot.src === desiredClip.src &&
      queuedSlot.loop === desiredClip.loop
    ) {
      return;
    }

    pendingSlotRef.current = nextIdx;
    setSlots((prev) => (nextIdx === 0 ? [desiredClip, prev[1]] : [prev[0], desiredClip]));

    if (swapTimerRef.current !== null) {
      window.clearTimeout(swapTimerRef.current);
      swapTimerRef.current = null;
    }

    if (nextEl && queuedSlot.src === desiredClip.src && nextEl.readyState >= 2) {
      commitSlotSwap(nextIdx);
      return;
    }

    swapTimerRef.current = window.setTimeout(() => {
      commitSlotSwap(nextIdx);
    }, 160);
  }, [commitSlotSwap, desiredClip, playVideo]);

  const advancePhaseFromSlot = useCallback((slotIdx: 0 | 1) => {
    if (slotIdx !== activeSlotRef.current) return;
    if (phaseRef.current === 'working_enter') {
      setPhase('working_loop');
    } else if (phaseRef.current === 'working_exit' || phaseRef.current === 'greeting') {
      setPhase('normal');
    }
  }, []);

  if (!playVideo || !desiredClip.src) {
    return (
      <img
        src={desiredClip.poster}
        alt={alt}
        width={sizePx}
        height={sizePx}
        decoding="async"
        data-default-companion={isDefaultCompanion ? 'true' : 'false'}
        className={`companion-portrait-media h-full w-full ${className}`}
      />
    );
  }

  return (
    <div className="portrait-layer-stack" data-phase={phase}>
      {([0, 1] as const).map((slotIdx) => {
        const slot = slots[slotIdx];
        const isActive = activeSlot === slotIdx;
        return (
          <video
            key={slotIdx}
            ref={(el) => {
              videoRefs.current[slotIdx] = el;
            }}
            data-slot={slotIdx}
            data-active={isActive ? 'true' : 'false'}
            aria-hidden={!isActive}
            src={slot.src ?? undefined}
            poster={slot.poster}
            muted
            loop={slot.loop}
            playsInline
            preload="auto"
            onLoadedData={() => {
              if (pendingSlotRef.current === slotIdx) {
                commitSlotSwap(slotIdx);
              }
            }}
            onCanPlay={(e) => {
              const el = e.currentTarget;
              el.defaultMuted = true;
              el.muted = true;
              if (pendingSlotRef.current === slotIdx) {
                commitSlotSwap(slotIdx);
              } else if (isActive && el.paused && playVideo) {
                void el.play().catch(() => undefined);
              }
            }}
            onTimeUpdate={(e) => {
              if (!isActive || slot.loop || pendingSlotRef.current !== null) return;
              const el = e.currentTarget;
              if (el.duration > 0.5 && el.duration - el.currentTime <= 0.22) {
                advancePhaseFromSlot(slotIdx);
              }
            }}
            onEnded={() => {
              advancePhaseFromSlot(slotIdx);
            }}
            onError={() => {
              if (!slot.src) return;
              if (slot.src.includes('ailora-working-loop.mp4')) {
                setFailedLoopClip(true);
              } else if (slot.src.includes('ailora-working-exit.mp4')) {
                setPhase('normal');
              } else if (slot.src.includes('ailora-greeting.mp4')) {
                setFailedExtraClips((prev) => new Set(prev).add('greeting'));
                setPhase('normal');
              } else if (slot.src.includes('ailora-checking.mp4')) {
                setFailedExtraClips((prev) => new Set(prev).add('checking'));
              } else if (slot.src.includes('ailora-attention.mp4')) {
                setFailedExtraClips((prev) => new Set(prev).add('attention'));
              }
            }}
            data-default-companion={isDefaultCompanion ? 'true' : 'false'}
            className={`portrait-layer companion-portrait-media ${className}`}
          />
        );
      })}
    </div>
  );
}

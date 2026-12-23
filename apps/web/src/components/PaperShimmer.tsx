import {
  Component,
  Suspense,
  lazy,
  useEffect,
  useRef,
  useState,
  useSyncExternalStore,
} from 'react';
import type { ReactNode } from 'react';
import type { MotionIntensity } from '../lib/types.js';

const LazyPaperShimmerCanvas = lazy(() => import('./PaperShimmerCanvas.js'));

class ShaderErrorBoundary extends Component<
  { readonly children?: ReactNode },
  { failed: boolean }
> {
  override state = { failed: false };

  static getDerivedStateFromError(): { failed: boolean } {
    return { failed: true };
  }

  override render(): ReactNode {
    return this.state.failed ? null : (this.props.children ?? null);
  }
}

export type PaperShimmerVariant = 'startup' | 'empty';

export interface PaperShimmerProps {
  readonly variant?: PaperShimmerVariant | undefined;
  readonly className?: string | undefined;
}

const REDUCED_MOTION_QUERY = '(prefers-reduced-motion: reduce)';

function subscribeReducedMotion(onChange: () => void): () => void {
  if (typeof window === 'undefined' || typeof window.matchMedia !== 'function') {
    return () => {};
  }
  let media: MediaQueryList | undefined;
  try {
    media = window.matchMedia(REDUCED_MOTION_QUERY);
  } catch {
    return () => {};
  }
  if (!media) return () => {};
  const listener = () => onChange();
  if (typeof media.addEventListener === 'function') {
    media.addEventListener('change', listener);
    return () => media.removeEventListener('change', listener);
  }
  if (typeof media.addListener === 'function') {
    media.addListener(listener);
    return () => media.removeListener(listener);
  }
  return () => {};
}

function getReducedMotion(): boolean {
  if (typeof window === 'undefined' || typeof window.matchMedia !== 'function') return false;
  try {
    return window.matchMedia(REDUCED_MOTION_QUERY)?.matches === true;
  } catch {
    return false;
  }
}

function readDocumentMotion(): MotionIntensity {
  if (typeof document === 'undefined') return 'full';
  const value = document.documentElement.dataset.motion;
  return value === 'soft' || value === 'off' ? value : 'full';
}

function supportsWebGl2(): boolean {
  if (typeof document === 'undefined' || typeof WebGL2RenderingContext === 'undefined') {
    return false;
  }
  try {
    const canvas = document.createElement('canvas');
    const gl = canvas.getContext('webgl2');
    if (!gl) return false;
    gl.getExtension('WEBGL_lose_context')?.loseContext();
    return true;
  } catch {
    return false;
  }
}

/**
 * Decorative paper-fiber shimmer for startup and selected empty surfaces (ADR-0081).
 * Renders nothing animated under motion-off / prefers-reduced-motion and never blocks input.
 */
export function PaperShimmer({ variant = 'empty', className }: PaperShimmerProps) {
  const systemReduced = useSyncExternalStore(subscribeReducedMotion, getReducedMotion, () => false);
  const wrapperRef = useRef<HTMLDivElement | null>(null);
  const [documentMotion, setDocumentMotion] = useState<MotionIntensity>(readDocumentMotion);
  const [inView, setInView] = useState(false);
  const [documentHidden, setDocumentHidden] = useState(
    typeof document !== 'undefined' && document.hidden === true,
  );
  const [webGlReady, setWebGlReady] = useState(false);

  const activeMotion: MotionIntensity = systemReduced ? 'off' : documentMotion;
  const motionActive = activeMotion !== 'off';

  useEffect(() => {
    if (typeof document === 'undefined') return;
    const root = document.documentElement;
    const observer = new MutationObserver(() => setDocumentMotion(readDocumentMotion()));
    observer.observe(root, { attributes: true, attributeFilter: ['data-motion'] });
    return () => observer.disconnect();
  }, []);

  useEffect(() => {
    if (!motionActive || typeof window === 'undefined') {
      setInView(false);
      setWebGlReady(false);
      return;
    }
    if (!supportsWebGl2()) {
      setWebGlReady(false);
      return;
    }
    setWebGlReady(true);
    const node = wrapperRef.current;
    let intersectionObserver: IntersectionObserver | null = null;
    if (typeof IntersectionObserver === 'function' && node) {
      intersectionObserver = new IntersectionObserver(
        ([entry]) => setInView(entry?.isIntersecting ?? true),
        { threshold: 0.01 },
      );
      intersectionObserver.observe(node);
    } else {
      setInView(true);
    }
    const onVisibilityChange = () => setDocumentHidden(document.hidden === true);
    document.addEventListener('visibilitychange', onVisibilityChange);
    onVisibilityChange();
    return () => {
      intersectionObserver?.disconnect();
      document.removeEventListener('visibilitychange', onVisibilityChange);
    };
  }, [motionActive]);

  const paused = activeMotion === 'off' || documentHidden || !inView;
  const showCanvas = motionActive && webGlReady && inView && !documentHidden;

  return (
    <div
      ref={wrapperRef}
      className={`paper-shimmer paper-shimmer--${variant}${className ? ` ${className}` : ''}`}
      aria-hidden="true"
      data-variant={variant}
      data-motion-state={activeMotion}
      data-paused={paused ? 'true' : 'false'}
    >
      {showCanvas ? (
        <ShaderErrorBoundary>
          <Suspense fallback={null}>
            <LazyPaperShimmerCanvas motion={activeMotion === 'soft' ? 'soft' : 'full'} />
          </Suspense>
        </ShaderErrorBoundary>
      ) : null}
    </div>
  );
}

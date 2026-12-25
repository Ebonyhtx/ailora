import {
  forwardRef,
  useCallback,
  useLayoutEffect,
  useRef,
  useState,
  type IframeHTMLAttributes,
} from 'react';

export interface SandboxedHtmlFrameProps extends Omit<
  IframeHTMLAttributes<HTMLIFrameElement>,
  'src' | 'srcDoc'
> {
  readonly html: string;
}

/**
 * Sandboxed HTML preview with a real-layout viewport contract (ADR-0082).
 *
 * A `srcDoc` iframe starts parsing as soon as React inserts it, before the browser has
 * laid out the new element. Inline app scripts can therefore read `window.innerWidth` /
 * `innerHeight` as 0, initialize a 1×1 canvas, and never receive a later `resize` event
 * once the iframe gets its container viewport. Commit `srcDoc` only after the frame has
 * a non-zero layout box so viewport-reading apps initialize against the real viewport.
 */
export const SandboxedHtmlFrame = forwardRef<HTMLIFrameElement, SandboxedHtmlFrameProps>(
  function SandboxedHtmlFrame({ html, ...iframeProps }, forwardedRef) {
    const frameRef = useRef<HTMLIFrameElement | null>(null);
    const [htmlReady, setHtmlReady] = useState(false);

    const assignRef = useCallback(
      (node: HTMLIFrameElement | null) => {
        frameRef.current = node;
        if (typeof forwardedRef === 'function') {
          // React 19 invokes a returned cleanup function instead of calling the ref with null.
          const result: unknown = (forwardedRef as (instance: HTMLIFrameElement | null) => unknown)(
            node,
          );
          if (typeof result === 'function') {
            const cleanup = result as () => void;
            return () => {
              frameRef.current = null;
              cleanup();
            };
          }
          return;
        }
        if (forwardedRef) forwardedRef.current = node;
      },
      [forwardedRef],
    );

    useLayoutEffect(() => {
      const frame = frameRef.current;
      if (!frame) return;
      let cancelled = false;
      let finished = false;
      let observer: ResizeObserver | null = null;
      let fallbackTimer: ReturnType<typeof setInterval> | null = null;
      const commitIfLaidOut = () => {
        if (cancelled || finished) return true;
        const rect = frame.getBoundingClientRect();
        if (rect.width > 0 && rect.height > 0) {
          finished = true;
          setHtmlReady(true);
          return true;
        }
        return false;
      };
      if (!commitIfLaidOut()) {
        if (typeof ResizeObserver === 'function') {
          observer = new ResizeObserver(() => {
            if (commitIfLaidOut()) {
              observer?.disconnect();
              observer = null;
            }
          });
          observer.observe(frame);
        } else {
          fallbackTimer = setInterval(() => {
            if (commitIfLaidOut() && fallbackTimer !== null) {
              clearInterval(fallbackTimer);
              fallbackTimer = null;
            }
          }, 100);
        }
      }
      return () => {
        cancelled = true;
        observer?.disconnect();
        if (fallbackTimer !== null) clearInterval(fallbackTimer);
      };
    }, []);

    return <iframe ref={assignRef} {...iframeProps} {...(htmlReady ? { srcDoc: html } : {})} />;
  },
);

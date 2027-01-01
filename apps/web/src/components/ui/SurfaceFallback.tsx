import { useEffect, useState } from 'react';
import { Spinner } from './Spinner.js';

export const SURFACE_SLOW_TIMEOUT_MS = 8000;

export interface SurfaceFallbackProps {
  readonly label?: string | undefined;
  readonly overlay?: boolean | undefined;
  readonly slowHint?: string | undefined;
  readonly retryLabel?: string | undefined;
  readonly closeLabel?: string | undefined;
  readonly onRetry?: (() => void) | undefined;
  readonly onClose?: (() => void) | undefined;
  readonly slowTimeoutMs?: number | undefined;
}

/**
 * Quiet loading surface used while an interaction-level chunk is fetched.
 * Overlays always allow Esc/backdrop escape and reveal Retry/Close controls after a soft timeout
 * so users are never trapped behind a blur mask on slow WAN links (ADR-0124).
 */
export function SurfaceFallback({
  label,
  overlay = false,
  slowHint,
  retryLabel,
  closeLabel,
  onRetry,
  onClose,
  slowTimeoutMs = SURFACE_SLOW_TIMEOUT_MS,
}: SurfaceFallbackProps) {
  const [timedOut, setTimedOut] = useState(false);

  useEffect(() => {
    setTimedOut(false);
    if (!onRetry && !onClose && !slowHint) return;
    const timer = window.setTimeout(() => {
      setTimedOut(true);
    }, slowTimeoutMs);
    return () => window.clearTimeout(timer);
  }, [onClose, onRetry, slowHint, slowTimeoutMs]);

  useEffect(() => {
    if (!overlay || !onClose) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key !== 'Escape') return;
      event.preventDefault();
      onClose();
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [onClose, overlay]);

  return (
    <div
      className={
        overlay
          ? 'surface-fallback surface-fallback-overlay surface-fallback-stack'
          : 'surface-fallback surface-fallback-stack'
      }
      role="status"
      aria-live="polite"
      onClick={
        overlay && onClose
          ? (event) => {
              if (event.target === event.currentTarget) onClose();
            }
          : undefined
      }
    >
      <div className="surface-fallback-row">
        <Spinner size={20} />
        {label ? <span>{label}</span> : null}
      </div>
      {timedOut ? (
        <div className="surface-fallback-slow">
          {slowHint ? <span className="surface-fallback-hint">{slowHint}</span> : null}
          {onRetry || onClose ? (
            <div className="surface-fallback-actions">
              {onRetry && retryLabel ? (
                <button
                  type="button"
                  onClick={onRetry}
                  className="ailora-btn ailora-btn-paper ailora-btn-sm rounded-full"
                >
                  {retryLabel}
                </button>
              ) : null}
              {onClose && closeLabel ? (
                <button
                  type="button"
                  onClick={onClose}
                  className="ailora-btn ailora-btn-ghost ailora-btn-sm rounded-full"
                >
                  {closeLabel}
                </button>
              ) : null}
            </div>
          ) : null}
        </div>
      ) : null}
    </div>
  );
}

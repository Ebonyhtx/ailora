import {
  Component,
  Fragment,
  Suspense,
  useCallback,
  useEffect,
  useState,
  type ReactNode,
} from 'react';
import {
  allocateSurfaceRetryToken,
  classifySurfaceLoadError,
  SurfaceRetryContext,
} from '../../lib/lazy-surface.js';
import { SurfaceFallback } from './SurfaceFallback.js';

interface ErrorBoundaryProps {
  readonly children: ReactNode;
  readonly renderFallback: (error: unknown, reset: () => void) => ReactNode;
}

interface ErrorBoundaryState {
  readonly hasError: boolean;
  readonly error: unknown;
}

class SilentErrorBoundary extends Component<ErrorBoundaryProps, ErrorBoundaryState> {
  override state: ErrorBoundaryState = { hasError: false, error: null };

  static getDerivedStateFromError(error: unknown): ErrorBoundaryState {
    return { hasError: true, error };
  }

  private readonly reset = () => {
    this.setState({ hasError: false, error: null });
  };

  override render() {
    if (this.state.hasError) {
      return this.props.renderFallback(this.state.error, this.reset);
    }
    return this.props.children;
  }
}

interface SurfaceErrorViewProps {
  readonly error: unknown;
  readonly errorLabel: string;
  readonly staleErrorLabel?: string | undefined;
  readonly reloadLabel: string;
  readonly retryLabel?: string | undefined;
  readonly closeLabel?: string | undefined;
  readonly overlay: boolean;
  readonly onRetry: () => void;
  readonly onClose?: (() => void) | undefined;
}

function SurfaceErrorView({
  error,
  errorLabel,
  staleErrorLabel,
  reloadLabel,
  retryLabel,
  closeLabel,
  overlay,
  onRetry,
  onClose,
}: SurfaceErrorViewProps) {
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

  const errorKind = classifySurfaceLoadError(error);
  const message = errorKind === 'chunk_or_auth' && staleErrorLabel ? staleErrorLabel : errorLabel;

  return (
    <div
      className={
        overlay
          ? 'surface-fallback surface-fallback-overlay surface-error'
          : 'surface-fallback surface-error'
      }
      role="alert"
      data-surface-error-kind={errorKind}
      onClick={
        overlay && onClose
          ? (event) => {
              if (event.target === event.currentTarget) onClose();
            }
          : undefined
      }
    >
      <span>{message}</span>
      <div className="surface-fallback-actions">
        <button
          type="button"
          onClick={() => window.location.reload()}
          className="ailora-btn ailora-btn-paper ailora-btn-sm rounded-full"
        >
          {reloadLabel}
        </button>
        {retryLabel ? (
          <button
            type="button"
            onClick={onRetry}
            className="ailora-btn ailora-btn-ghost ailora-btn-sm rounded-full"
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
    </div>
  );
}

export interface SurfaceBoundaryProps {
  readonly children: ReactNode;
  readonly loadingLabel?: string | undefined;
  readonly errorLabel: string;
  readonly staleErrorLabel?: string | undefined;
  readonly reloadLabel: string;
  readonly retryLabel?: string | undefined;
  readonly closeLabel?: string | undefined;
  readonly slowHint?: string | undefined;
  readonly overlay?: boolean | undefined;
  readonly onClose?: (() => void) | undefined;
  readonly slowTimeoutMs?: number | undefined;
}

/**
 * Suspense + error boundary for interaction-level lazy surfaces. Keeps the rest
 * of the desk alive, exposes Esc/Close escape and soft-timeout retry on overlays,
 * and distinguishes stale chunk / expired session failures for clean reload recovery.
 */
export function SurfaceBoundary({
  children,
  loadingLabel,
  errorLabel,
  staleErrorLabel,
  reloadLabel,
  retryLabel,
  closeLabel,
  slowHint,
  overlay = false,
  onClose,
  slowTimeoutMs,
}: SurfaceBoundaryProps) {
  const [retryToken, setRetryToken] = useState<number>(() => allocateSurfaceRetryToken());

  const bumpRetry = useCallback(() => {
    setRetryToken(() => allocateSurfaceRetryToken());
  }, []);

  return (
    <SurfaceRetryContext.Provider value={retryToken}>
      <SilentErrorBoundary
        renderFallback={(error, reset) => (
          <SurfaceErrorView
            error={error}
            errorLabel={errorLabel}
            staleErrorLabel={staleErrorLabel}
            reloadLabel={reloadLabel}
            retryLabel={retryLabel}
            closeLabel={closeLabel}
            overlay={overlay}
            onRetry={() => {
              setRetryToken(() => allocateSurfaceRetryToken());
              reset();
            }}
            onClose={onClose}
          />
        )}
      >
        <Suspense
          fallback={
            <SurfaceFallback
              key={retryToken}
              label={loadingLabel}
              overlay={overlay}
              slowHint={slowHint}
              retryLabel={retryLabel}
              closeLabel={closeLabel}
              onRetry={bumpRetry}
              onClose={onClose}
              slowTimeoutMs={slowTimeoutMs}
            />
          }
        >
          <Fragment key={retryToken}>{children}</Fragment>
        </Suspense>
      </SilentErrorBoundary>
    </SurfaceRetryContext.Provider>
  );
}

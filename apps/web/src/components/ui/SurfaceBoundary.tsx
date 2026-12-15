import { Component, Suspense, type ReactNode } from 'react';
import { SurfaceFallback } from './SurfaceFallback.js';

interface ErrorBoundaryProps {
  readonly children: ReactNode;
  readonly fallback: ReactNode;
}

interface ErrorBoundaryState {
  readonly hasError: boolean;
}

class SilentErrorBoundary extends Component<ErrorBoundaryProps, ErrorBoundaryState> {
  override state: ErrorBoundaryState = { hasError: false };

  static getDerivedStateFromError(): ErrorBoundaryState {
    return { hasError: true };
  }

  override render() {
    if (this.state.hasError) return this.props.fallback;
    return this.props.children;
  }
}

export interface SurfaceBoundaryProps {
  readonly children: ReactNode;
  readonly loadingLabel?: string | undefined;
  readonly errorLabel: string;
  readonly reloadLabel: string;
  readonly overlay?: boolean | undefined;
}

/**
 * Suspense + error boundary for interaction-level lazy surfaces. Keeps the rest
 * of the desk alive and offers a reload recovery when a chunk cannot load.
 */
export function SurfaceBoundary({
  children,
  loadingLabel,
  errorLabel,
  reloadLabel,
  overlay = false,
}: SurfaceBoundaryProps) {
  const errorFallback = (
    <div
      className={
        overlay
          ? 'surface-fallback surface-fallback-overlay surface-error'
          : 'surface-fallback surface-error'
      }
      role="alert"
    >
      <span>{errorLabel}</span>
      <button
        type="button"
        onClick={() => window.location.reload()}
        className="ailora-btn ailora-btn-paper ailora-btn-sm rounded-full"
      >
        {reloadLabel}
      </button>
    </div>
  );
  return (
    <SilentErrorBoundary fallback={errorFallback}>
      <Suspense fallback={<SurfaceFallback label={loadingLabel} overlay={overlay} />}>
        {children}
      </Suspense>
    </SilentErrorBoundary>
  );
}

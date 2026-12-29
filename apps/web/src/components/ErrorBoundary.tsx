import { Component, type ReactNode } from 'react';
import { getCopy } from '../lib/i18n.js';

interface ErrorBoundaryProps {
  readonly children: ReactNode;
}

interface ErrorBoundaryState {
  readonly hasError: boolean;
}

/**
 * Calm Cotton Paper root ErrorBoundary (ADR-0114): catches unexpected render failures
 * without exposing raw stack traces or internal identifiers, offering a 1-click reload.
 */
export class ErrorBoundary extends Component<ErrorBoundaryProps, ErrorBoundaryState> {
  override state: ErrorBoundaryState = { hasError: false };

  static getDerivedStateFromError(): ErrorBoundaryState {
    return { hasError: true };
  }

  override componentDidCatch(): void {
    // Keep failure state calm and local; no telemetry beacons.
  }

  override render(): ReactNode {
    if (!this.state.hasError) {
      return this.props.children;
    }
    const isZh =
      typeof document !== 'undefined' &&
      (document.documentElement.lang || '').toLowerCase().startsWith('zh');
    const commonCopy = getCopy(isZh ? 'zh-CN' : 'en-US').common;
    return (
      <main
        role="alert"
        className="min-h-dvh flex flex-col items-center justify-center px-6 py-10 text-center"
        style={{
          background: 'var(--ailora-surface-canvas)',
          color: 'var(--ailora-text-primary)',
        }}
      >
        <div
          className="w-full max-w-[420px] rounded-[20px] p-6"
          style={{
            background: 'var(--ailora-surface-elevated)',
            border: '1px solid var(--ailora-border-subtle)',
            boxShadow: 'var(--ailora-shadow-card)',
          }}
        >
          <h1 className="ailora-serif text-lg font-medium mb-2">{commonCopy.errorBoundaryTitle}</h1>
          <p className="text-sm mb-5" style={{ color: 'var(--ailora-text-secondary)' }}>
            {commonCopy.errorBoundaryBody}
          </p>
          <button
            type="button"
            className="ailora-btn ailora-btn-seal rounded-full px-5 min-h-[44px]"
            onClick={() => window.location.reload()}
          >
            {commonCopy.errorBoundaryReload}
          </button>
        </div>
      </main>
    );
  }
}

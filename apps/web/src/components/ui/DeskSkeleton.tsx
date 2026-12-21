export type DeskSkeletonVariant = 'collection' | 'watch' | 'usage' | 'card';

export interface DeskSkeletonProps {
  readonly variant?: DeskSkeletonVariant | undefined;
  readonly rows?: number | undefined;
  readonly className?: string | undefined;
  readonly label?: string | undefined;
}

/**
 * Warm-paper / charcoal-paper loading placeholder. Shimmer is a GPU-only transform sweep
 * driven by design tokens; `data-motion="off"` and reduced-motion leave it completely still.
 */
export function DeskSkeleton({
  variant = 'collection',
  rows = 4,
  className = '',
  label,
}: DeskSkeletonProps) {
  const count = Math.max(1, Math.min(rows, 8));
  return (
    <div
      className={`desk-skeleton desk-skeleton-${variant} ${className}`.trim()}
      data-desk-skeleton={variant}
      data-glyph="true"
      role="status"
      aria-busy="true"
      aria-live="polite"
      aria-label={label}
    >
      {variant === 'usage' ? (
        <>
          <div className="desk-skeleton-metrics">
            {Array.from({ length: count }, (_, index) => (
              <span key={index} className="desk-skeleton-card desk-skeleton-metric" />
            ))}
          </div>
          <span className="desk-skeleton-card desk-skeleton-chart" />
        </>
      ) : variant === 'collection' ? (
        <>
          <div className="desk-skeleton-toolbar">
            <span className="desk-skeleton-pill" />
            <span className="desk-skeleton-pill" />
            <span className="desk-skeleton-pill" />
          </div>
          <div className="desk-skeleton-grid">
            {Array.from({ length: count }, (_, index) => (
              <div key={index} className="desk-skeleton-card desk-skeleton-tile">
                <span className="desk-skeleton-squircle" />
                <span className="desk-skeleton-stack">
                  <span className="desk-skeleton-line desk-skeleton-line-lg" />
                  <span className="desk-skeleton-line desk-skeleton-line-sm" />
                </span>
              </div>
            ))}
          </div>
        </>
      ) : (
        <div className="desk-skeleton-list">
          {Array.from({ length: count }, (_, index) => (
            <div key={index} className="desk-skeleton-card desk-skeleton-row">
              <span className="desk-skeleton-squircle desk-skeleton-squircle-sm" />
              <span className="desk-skeleton-stack">
                <span className="desk-skeleton-line desk-skeleton-line-lg" />
                <span className="desk-skeleton-line desk-skeleton-line-sm" />
              </span>
            </div>
          ))}
        </div>
      )}
    </div>
  );
}

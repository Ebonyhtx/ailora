export interface SpinnerProps {
  readonly size?: number;
  readonly className?: string | undefined;
  readonly label?: string | undefined;
}

/**
 * Minimal inline-SVG arc spinner (no Shadow DOM, no extra packages).
 * Inherits `currentColor`, stays <=20px, and freezes completely under
 * `data-motion="off"` / `prefers-reduced-motion`.
 */
export function Spinner({ size = 16, className = '', label }: SpinnerProps) {
  const dimension = Math.min(20, Math.max(12, size));
  return (
    <svg
      data-slot="spinner"
      className={`spinner-svg ${className}`.trim()}
      width={dimension}
      height={dimension}
      viewBox="0 0 20 20"
      fill="none"
      role={label ? 'status' : undefined}
      aria-label={label}
      aria-hidden={label ? undefined : true}
      focusable="false"
    >
      <circle
        className="spinner-track"
        cx="10"
        cy="10"
        r="7.5"
        stroke="currentColor"
        strokeWidth="1.8"
      />
      <path
        className="spinner-arc"
        d="M10 2.5a7.5 7.5 0 0 1 6.5 3.75"
        stroke="currentColor"
        strokeWidth="1.8"
      />
    </svg>
  );
}

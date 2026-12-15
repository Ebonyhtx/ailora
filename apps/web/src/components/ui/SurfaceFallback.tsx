import { Spinner } from './Spinner.js';

export interface SurfaceFallbackProps {
  readonly label?: string | undefined;
  readonly overlay?: boolean | undefined;
}

/**
 * Quiet loading surface used while an interaction-level chunk is fetched.
 */
export function SurfaceFallback({ label, overlay = false }: SurfaceFallbackProps) {
  return (
    <div
      className={overlay ? 'surface-fallback surface-fallback-overlay' : 'surface-fallback'}
      role="status"
      aria-live="polite"
    >
      <Spinner size={20} />
      {label ? <span>{label}</span> : null}
    </div>
  );
}

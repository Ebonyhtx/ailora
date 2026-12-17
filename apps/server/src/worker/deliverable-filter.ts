/**
 * Shared deliverable visibility rule for builtin workers, external adapters, and the
 * acceptance pipeline. `RESULT.md` at the workspace root was legacy internal bookkeeping
 * (never a user deliverable); nested files named `result.md` remain legitimate content.
 */
export function isInternalDeliverablePath(relPath: string): boolean {
  let normalized = relPath.trim().replace(/\\/g, '/');
  while (normalized.startsWith('./') || normalized.startsWith('/')) {
    normalized = normalized.startsWith('./') ? normalized.slice(2) : normalized.slice(1);
  }
  normalized = normalized.replace(/\/+/g, '/');
  return normalized.toLowerCase() === 'result.md';
}

/**
 * Shared deliverable visibility rule for builtin workers, external adapters, and the
 * acceptance pipeline. `RESULT.md` at the workspace root was legacy internal bookkeeping
 * (never a user deliverable); nested files named `result.md` remain legitimate content.
 */
export function isInternalDeliverablePath(relPath: string): boolean {
  const normalized = relPath
    .replace(/\\/g, '/')
    .replace(/^\.?\//, '')
    .replace(/^\/+/, '');
  return normalized.toLowerCase() === 'result.md';
}

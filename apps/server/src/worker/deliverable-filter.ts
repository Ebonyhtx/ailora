/**
 * Shared deliverable visibility rule for builtin workers, external adapters, and the
 * acceptance pipeline. `RESULT.md` at a task workspace root was legacy internal bookkeeping
 * (never a user deliverable). Accepts both workspace-relative (`RESULT.md`) and canonical
 * data-relative (`tasks/<runId>/RESULT.md`, with or without leading slash) source paths;
 * nested files named `result.md` remain legitimate content.
 */
export function isInternalDeliverablePath(relPath: string): boolean {
  let normalized = relPath.trim().replace(/\\/g, '/');
  while (normalized.startsWith('./') || normalized.startsWith('/')) {
    normalized = normalized.startsWith('./') ? normalized.slice(2) : normalized.slice(1);
  }
  normalized = normalized.replace(/\/+/g, '/');
  const lower = normalized.toLowerCase();
  return lower === 'result.md' || /^tasks\/[^/]+\/result\.md$/.test(lower);
}

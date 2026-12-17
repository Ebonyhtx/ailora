/**
 * Shared deliverable visibility rule for builtin workers, external adapters, and the
 * acceptance pipeline. `RESULT.md` at a task workspace root was legacy internal bookkeeping
 * (never a user deliverable).
 *
 * Workspace-relative callers (finish/edit inputs, external adapter scans) match only root
 * `RESULT.md` by default, so legitimate workspace files such as `tasks/notes/result.md`
 * remain deliverable. Callers holding a known task workspace subdir (e.g. `tasks/<runId>`)
 * pass `{ workspaceSubdir }` to also match that workspace root's canonical data-relative
 * `tasks/<runId>/RESULT.md`; deeper nested `result.md` files stay legitimate content.
 */
export interface InternalDeliverablePathOptions {
  readonly workspaceSubdir?: string | undefined;
}

function normalizePath(raw: string): string {
  let normalized = raw.trim().replace(/\\/g, '/');
  while (normalized.startsWith('./') || normalized.startsWith('/')) {
    normalized = normalized.startsWith('./') ? normalized.slice(2) : normalized.slice(1);
  }
  return normalized.replace(/\/+/g, '/');
}

export function isInternalDeliverablePath(
  relPath: string,
  options: InternalDeliverablePathOptions = {},
): boolean {
  const lower = normalizePath(relPath).toLowerCase();
  if (lower === 'result.md') return true;
  if (!options.workspaceSubdir) return false;
  const workspace = normalizePath(options.workspaceSubdir).replace(/\/+$/, '').toLowerCase();
  return workspace.length > 0 && lower === `${workspace}/result.md`;
}

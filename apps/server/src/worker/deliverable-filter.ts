/**
 * Shared deliverable visibility rule for builtin workers, external adapters, and the
 * acceptance pipeline. `RESULT.md` at a task workspace root was legacy internal bookkeeping
 * (never a user deliverable).
 *
 * Workspace-relative callers (builtin finish/edit, external adapter scans) only match root
 * `RESULT.md` by default, so a legitimate workspace file such as `tasks/notes/result.md`
 * remains deliverable. Data-relative callers (library `worker_source_path` tags, resolved
 * `resolveSafeDataPath` paths) pass `{ dataRelative: true }` to also match canonical
 * `tasks/<runId>/RESULT.md`; deeper nested `result.md` files stay legitimate content.
 */
export interface InternalDeliverablePathOptions {
  readonly dataRelative?: boolean | undefined;
}

export function isInternalDeliverablePath(
  relPath: string,
  options: InternalDeliverablePathOptions = {},
): boolean {
  let normalized = relPath.trim().replace(/\\/g, '/');
  while (normalized.startsWith('./') || normalized.startsWith('/')) {
    normalized = normalized.startsWith('./') ? normalized.slice(2) : normalized.slice(1);
  }
  normalized = normalized.replace(/\/+/g, '/');
  const lower = normalized.toLowerCase();
  if (lower === 'result.md') return true;
  return options.dataRelative === true && /^tasks\/[^/]+\/result\.md$/.test(lower);
}

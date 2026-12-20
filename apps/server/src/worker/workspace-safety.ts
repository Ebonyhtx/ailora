import { lstatSync, realpathSync, type Stats } from 'node:fs';
import { resolve, sep } from 'node:path';
import { AiloraError, type AiloraErrorCode } from '@ailora/protocol';

function lstatOrNull(path: string, code: AiloraErrorCode): Stats | null {
  try {
    return lstatSync(path);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return null;
    throw new AiloraError(code, 'Unable to inspect run workspace path safely');
  }
}

/**
 * Rejects symlink/junction traversals anywhere between a run workspace root and an artifact
 * destination, and re-validates the destination after creation. Uses lstat on every component
 * (never existsSync, which follows dangling symlinks) so a symlink whose target does not exist
 * yet is still refused before any write. Shared by ACP and A2A artifact materialization so both
 * external runtimes enforce the same server-side workspace boundary.
 */
export function assertNoWorkspaceSymlinkPath(
  rootAbs: string,
  destinationAbs: string,
  code: AiloraErrorCode = 'ERR_RUNNER_WORKSPACE_UNSAFE',
): void {
  const rootResolved = resolve(rootAbs);
  const rootStat = lstatOrNull(rootResolved, code);
  if (rootStat) {
    if (rootStat.isSymbolicLink()) {
      throw new AiloraError(code, 'Run workspace resolves to a symlink');
    }
    const realRoot = realpathSync(rootResolved);
    if (realRoot !== rootResolved) {
      throw new AiloraError(code, 'Run workspace resolves to a symlink');
    }
  }
  const destinationResolved = resolve(destinationAbs);
  if (
    destinationResolved !== rootResolved &&
    !destinationResolved.startsWith(`${rootResolved}${sep}`)
  ) {
    throw new AiloraError(code, 'Artifact path escapes run workspace');
  }
  const relative = destinationResolved.slice(rootResolved.length).replace(/^[/\\]+/, '');
  if (!relative) return;
  let cursor = rootResolved;
  for (const part of relative.split(/[/\\]+/)) {
    if (!part) continue;
    cursor = resolve(cursor, part);
    const stat = lstatOrNull(cursor, code);
    if (!stat) continue;
    if (stat.isSymbolicLink()) {
      throw new AiloraError(
        code,
        'Runner artifacts cannot cross a symlink inside the run workspace',
      );
    }
  }
}

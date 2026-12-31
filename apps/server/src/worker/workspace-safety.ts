import type { AiloraErrorCode } from '@ailora/protocol';
import { assertNoSymlinkPathWithinRoot } from '../config/shared-workspace.js';

/**
 * Rejects symlink/junction traversals anywhere between a run workspace root and an artifact
 * destination, and re-validates the destination after creation. Delegates to the shared
 * `assertNoSymlinkPathWithinRoot` guard in `config/shared-workspace.ts` so both shared workspace
 * tools and ACP/A2A external runtimes enforce the exact same boundary.
 */
export function assertNoWorkspaceSymlinkPath(
  rootAbs: string,
  destinationAbs: string,
  code: AiloraErrorCode = 'ERR_RUNNER_WORKSPACE_UNSAFE',
): void {
  assertNoSymlinkPathWithinRoot(rootAbs, destinationAbs, code);
}

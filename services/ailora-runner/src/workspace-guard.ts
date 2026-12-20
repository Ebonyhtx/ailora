import { createHash } from 'node:crypto';
import { existsSync, lstatSync, readdirSync, readFileSync, realpathSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { basename, isAbsolute, join, parse, resolve, sep } from 'node:path';
import { AiloraError, normalizeRunnerArtifactPath } from '@ailora/protocol';

export const SENSITIVE_PATH_SEGMENTS = new Set([
  '.ssh',
  '.aws',
  '.gnupg',
  '.kube',
  '.azure',
  '.gcloud',
  '.password-store',
  '.1password',
  'keychains',
  '.ailora-runner',
]);

const EXCLUDED_SCAN_DIRS = new Set(['.git', 'node_modules', '.snapshots', 'tool-outputs']);

const SENSITIVE_ARTIFACT_BASENAME_PATTERNS: readonly RegExp[] = [
  /^\.env(?:\.|$)/i,
  /^\.npmrc$/i,
  /^\.netrc$/i,
  /^\.git-credentials$/i,
  /^credentials(?:\.|$)/i,
  /^auth\.json$/i,
  /^token(?:s)?\.json$/i,
  /^runner[-_.]?state(?:\.json)?$/i,
  /^\.?runner[-_.]?state(?:\.json)?$/i,
  /^secrets?(?:\.|$)/i,
  /^id_(?:rsa|dsa|ecdsa|ed25519)(?:\.pub)?$/i,
  /\.(?:pem|key|p12|pfx|jks|keystore)$/i,
];

export interface WorkspaceGuardOptions {
  readonly homeDir?: string | undefined;
}

function isWithinRoot(candidate: string, root: string): boolean {
  return candidate === root || candidate.startsWith(`${root}${sep}`);
}

function normalizedPath(input: string): string {
  return resolve(input);
}

function isRootPath(candidate: string): boolean {
  const root = parse(candidate).root;
  return candidate === root || candidate.replace(/[\\/]+$/, '') === root.replace(/[\\/]+$/, '');
}

function assertNotSensitive(candidate: string, home: string): void {
  if (candidate.includes('\0')) {
    throw new AiloraError('ERR_WORKSPACE_FORBIDDEN', 'Workspace path contains NUL');
  }
  if (isRootPath(candidate)) {
    throw new AiloraError('ERR_WORKSPACE_FORBIDDEN', 'Filesystem root cannot be a workspace');
  }
  if (candidate === resolve(home) || candidate === parse(candidate).root) {
    throw new AiloraError('ERR_WORKSPACE_FORBIDDEN', 'Home directory root cannot be a workspace');
  }
  // Reject ancestors of the user home directory (drive user folders / POSIX home parents).
  if (isWithinRoot(resolve(home), candidate)) {
    throw new AiloraError(
      'ERR_WORKSPACE_FORBIDDEN',
      'Ancestor of the user home directory cannot be a workspace',
    );
  }
  const segments = candidate.split(/[/\\]+/).filter(Boolean);
  for (const segment of segments) {
    const lowered = segment.toLowerCase();
    if (SENSITIVE_PATH_SEGMENTS.has(lowered)) {
      throw new AiloraError(
        'ERR_WORKSPACE_FORBIDDEN',
        `Sensitive credential directory "${segment}" cannot be a workspace`,
      );
    }
  }
}

function canonicalExistingWorkspace(input: string, home: string): string {
  const resolved = normalizedPath(input);
  assertNotSensitive(resolved, home);
  if (!existsSync(resolved)) {
    throw new AiloraError('ERR_WORKSPACE_FORBIDDEN', 'Workspace directory does not exist');
  }
  const real = realpathSync(resolved);
  assertNotSensitive(real, home);
  const stat = statSync(real);
  if (!stat.isDirectory()) {
    throw new AiloraError('ERR_WORKSPACE_FORBIDDEN', 'Workspace path must be a directory');
  }
  return real;
}

/** Validates and canonicalizes the local explicit workspace allowlist. */
export function validateAllowedWorkspaces(
  workspaces: readonly string[],
  options: WorkspaceGuardOptions = {},
): string[] {
  const home = options.homeDir ?? homedir();
  if (!Array.isArray(workspaces) || workspaces.length === 0) {
    throw new AiloraError('ERR_WORKSPACE_FORBIDDEN', 'At least one allowed workspace is required');
  }
  const out: string[] = [];
  for (const raw of workspaces) {
    if (typeof raw !== 'string' || !raw.trim() || !isAbsolute(raw)) {
      throw new AiloraError(
        'ERR_WORKSPACE_FORBIDDEN',
        'Allowed workspaces must be absolute directory paths',
      );
    }
    const canonical = canonicalExistingWorkspace(raw.trim(), home);
    if (!out.includes(canonical)) out.push(canonical);
  }
  if (out.length === 0) {
    throw new AiloraError('ERR_WORKSPACE_FORBIDDEN', 'No valid workspace allowlist entries');
  }
  return out;
}

/**
 * Resolves a dispatch/profile workspace request against the local allowlist. The runner's
 * local configuration is authoritative: server-provided hints can only select an existing
 * allowlisted workspace, never widen it or escape through traversal/symlinks.
 */
export function resolveWorkspaceRequest(
  allowedWorkspaces: readonly string[],
  requested?: string | undefined,
  options: WorkspaceGuardOptions = {},
): string {
  const home = options.homeDir ?? homedir();
  const allowed = validateAllowedWorkspaces(allowedWorkspaces, options);
  if (requested === undefined) return allowed[0]!;
  if (typeof requested !== 'string' || !requested.trim() || requested.includes('\0')) {
    throw new AiloraError('ERR_WORKSPACE_FORBIDDEN', 'Invalid workspace request');
  }
  if (!isAbsolute(requested)) {
    throw new AiloraError(
      'ERR_WORKSPACE_FORBIDDEN',
      'Runner workspace request must be an absolute allowlisted directory',
    );
  }
  let candidate: string;
  try {
    candidate = canonicalExistingWorkspace(requested, home);
  } catch (err) {
    if (err instanceof AiloraError) throw err;
    throw new AiloraError('ERR_WORKSPACE_FORBIDDEN', 'Workspace request cannot be resolved');
  }
  const matched = allowed.find((root) => isWithinRoot(candidate, root));
  if (!matched) {
    throw new AiloraError(
      'ERR_WORKSPACE_FORBIDDEN',
      'Requested workspace is outside the local allowed_workspaces list',
    );
  }
  // Reject symlinked/disguised paths whose original request lexically escapes the allowlist.
  const lexical = normalizedPath(requested);
  if (!allowed.some((root) => isWithinRoot(lexical, root))) {
    throw new AiloraError('ERR_WORKSPACE_FORBIDDEN', 'Workspace path escapes the allowlist');
  }
  return candidate;
}

/** Validates a canonical relative artifact path (shared protocol canonicalizer). */
export function normalizeRelativeArtifactPath(raw: string): string | null {
  return normalizeRunnerArtifactPath(raw);
}

export function isSensitiveArtifactPath(relPath: string): boolean {
  const normalized = relPath.replace(/\\/g, '/');
  const segments = normalized.split('/').filter(Boolean);
  if (segments.length === 0) return true;
  for (const segment of segments) {
    if (EXCLUDED_SCAN_DIRS.has(segment)) return true;
    if (SENSITIVE_PATH_SEGMENTS.has(segment.toLowerCase())) return true;
  }
  const base = segments.at(-1) ?? '';
  return SENSITIVE_ARTIFACT_BASENAME_PATTERNS.some((re) => re.test(base));
}

function assertNoSymlinkChain(workspaceReal: string, relPath: string): string {
  const normalized = normalizeRelativeArtifactPath(relPath);
  if (!normalized) {
    throw new AiloraError('ERR_WORKSPACE_FORBIDDEN', 'Artifact path is not canonical relative');
  }
  if (isSensitiveArtifactPath(normalized)) {
    throw new AiloraError('ERR_WORKSPACE_FORBIDDEN', 'Sensitive credential path is refused');
  }
  let cursor = workspaceReal;
  for (const segment of normalized.split('/')) {
    cursor = join(cursor, segment);
    let stat;
    try {
      stat = lstatSync(cursor);
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === 'ENOENT') continue;
      throw new AiloraError('ERR_WORKSPACE_FORBIDDEN', 'Unable to inspect workspace path safely');
    }
    if (stat.isSymbolicLink()) {
      throw new AiloraError(
        'ERR_WORKSPACE_FORBIDDEN',
        'Symlinks are not allowed in workspace paths',
      );
    }
  }
  const dest = resolve(workspaceReal, normalized);
  if (!isWithinRoot(dest, workspaceReal)) {
    throw new AiloraError('ERR_WORKSPACE_FORBIDDEN', 'Artifact path escapes the workspace');
  }
  return dest;
}

/** Resolves a workspace-relative artifact path and enforces canonical/symlink rules. */
export function resolveArtifactPath(workspace: string, relPath: string): string {
  const realWorkspace = realpathSync(workspace);
  return assertNoSymlinkChain(realWorkspace, relPath);
}

/** Resolves an ACP client fs path (absolute inside workspace or relative) safely. */
export function resolveFsPathInsideWorkspace(workspace: string, rawPath: string): string {
  if (typeof rawPath !== 'string' || !rawPath.trim() || rawPath.includes('\0')) {
    throw new AiloraError('ERR_WORKSPACE_FORBIDDEN', 'Invalid filesystem path');
  }
  const realWorkspace = realpathSync(workspace);
  if (isAbsolute(rawPath)) {
    const resolved = resolve(rawPath);
    if (!isWithinRoot(resolved, realWorkspace) && resolved !== realWorkspace) {
      throw new AiloraError('ERR_WORKSPACE_FORBIDDEN', 'Filesystem path escapes the workspace');
    }
    if (resolved === realWorkspace) {
      throw new AiloraError('ERR_WORKSPACE_FORBIDDEN', 'Workspace root is not a file');
    }
    const rel = resolved.slice(realWorkspace.length).replace(/^[/\\]+/, '');
    return assertNoSymlinkChain(realWorkspace, rel);
  }
  return assertNoSymlinkChain(realWorkspace, rawPath.replace(/\\/g, '/'));
}

export interface WorkspaceFileInfo {
  readonly rel: string;
  readonly size: number;
  readonly sha256: string;
  readonly absPath: string;
}

export interface ScanLimits {
  readonly maxFiles: number;
  readonly maxFileBytes: number;
}

export const DEFAULT_SCAN_LIMITS: ScanLimits = {
  maxFiles: 500,
  maxFileBytes: 2 * 1024 * 1024,
};

function sha256File(path: string): string {
  const stat = lstatSync(path);
  if (!stat.isFile() || stat.isSymbolicLink()) {
    throw new AiloraError('ERR_WORKSPACE_FORBIDDEN', 'Artifact is not a regular file');
  }
  return createHash('sha256').update(readFileSync(path)).digest('hex');
}

export function scanWorkspaceFiles(
  workspace: string,
  limits: ScanLimits = DEFAULT_SCAN_LIMITS,
): Map<string, WorkspaceFileInfo> {
  const realWorkspace = realpathSync(workspace);
  const out = new Map<string, WorkspaceFileInfo>();
  let visited = 0;
  const visit = (dir: string, relDir: string): void => {
    if (visited >= limits.maxFiles) return;
    let entries;
    try {
      entries = readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      if (visited >= limits.maxFiles) return;
      if (entry.isSymbolicLink()) continue;
      const abs = join(dir, entry.name);
      const rel = relDir ? `${relDir}/${entry.name}` : entry.name;
      if (isSensitiveArtifactPath(rel)) continue;
      if (entry.isDirectory()) {
        if (EXCLUDED_SCAN_DIRS.has(entry.name)) continue;
        visit(abs, rel);
      } else if (entry.isFile()) {
        visited += 1;
        let stat;
        try {
          stat = lstatSync(abs);
        } catch {
          continue;
        }
        if (!stat.isFile() || stat.isSymbolicLink() || stat.size > limits.maxFileBytes) continue;
        const normalized = normalizeRelativeArtifactPath(rel);
        if (!normalized) continue;
        try {
          out.set(normalized, {
            rel: normalized,
            size: stat.size,
            sha256: sha256File(abs),
            absPath: abs,
          });
        } catch {
          // Skip files that vanish or turn into symlinks during the scan.
        }
      }
    }
  };
  visit(realWorkspace, '');
  return out;
}

export function collectWorkspaceChanges(
  workspace: string,
  before: ReadonlyMap<string, WorkspaceFileInfo>,
  limits: ScanLimits = DEFAULT_SCAN_LIMITS,
): WorkspaceFileInfo[] {
  const after = scanWorkspaceFiles(workspace, limits);
  const changed: WorkspaceFileInfo[] = [];
  for (const [rel, info] of after) {
    if (isSensitiveArtifactPath(rel)) continue;
    const prev = before.get(rel);
    if (prev && prev.sha256 === info.sha256) continue;
    // Re-validate immediately before returning so a concurrent symlink swap is refused.
    try {
      resolveArtifactPath(workspace, rel);
    } catch {
      continue;
    }
    changed.push(info);
  }
  return changed.sort((a, b) => a.rel.localeCompare(b.rel));
}

export function safeBasenameHint(path: string): string {
  return basename(path);
}

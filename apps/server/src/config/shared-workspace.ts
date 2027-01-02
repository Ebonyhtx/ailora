import { createHash, randomUUID } from 'node:crypto';
import {
  chmodSync,
  existsSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  rmdirSync,
  writeFileSync,
  type Stats,
} from 'node:fs';
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import {
  AiloraError,
  SHARED_WORKSPACE_AGENTS_DIR,
  SHARED_WORKSPACE_GOALS_DIR,
  SHARED_WORKSPACE_LEGACY_TASKS_DIR,
  SHARED_WORKSPACE_MEDIA_SCRATCH_REL,
  SHARED_WORKSPACE_ROOT_DIR,
  SHARED_WORKSPACE_SUBDIRS,
  SHARED_WORKSPACE_TOOL_OUTPUTS_REL,
  type AiloraErrorCode,
  type SharedWorkspaceSubdir,
} from '@ailora/protocol';
import { hasBlockedFsSegment, isBlockedFsPath, resolveSafeDataPath } from './workspace-fs.js';

/** Subdirectories under `<dataDir>/workspace/` searched by `/api/search` (翻找). */
export const SHARED_WORKSPACE_SEARCHABLE_SUBDIRS = ['projects', 'files', 'goals'] as const;

/** Directory names explicitly excluded from shared-workspace search, snapshots, and backups. */
export const SHARED_WORKSPACE_EXCLUDED_DIR_NAMES: ReadonlySet<string> = new Set([
  '.venv',
  'venv',
  'node_modules',
  '__pycache__',
  '.git',
  '.snapshots',
  'dist',
  'quarantine',
]);

/**
 * Top-level `<dataDir>/workspace/` subdirs that Steward housekeeping MUST NEVER delete.
 * Only `runs/*` (when unreferenced & stale) and `.scratch/{tool-outputs,media}/*` are prunable.
 */
export const PROTECTED_SHARED_WORKSPACE_SUBDIRS: ReadonlySet<string> = new Set([
  'projects',
  'files',
  'tools',
  'goals',
  'agents',
  'plugins',
  'plugin-data',
]);

/** Marker written in `workspace/runs/<slug>-<shortId>/` (outside `wt/`) for active git worktrees. */
export const SUBAGENT_WORKTREE_MARKER_FILE = '.ailora-worktree.json' as const;

const GOAL_ID_RE = /^[A-Za-z0-9_-]{1,128}$/;
const SHA256_RE = /^[0-9a-f]{64}$/;
const MANAGED_README_FILENAME = 'AILORA_README.md';

function lstatOrNull(absPath: string, code: AiloraErrorCode): Stats | null {
  try {
    return lstatSync(absPath);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return null;
    throw new AiloraError(code, 'Unable to inspect workspace path safely');
  }
}

/**
 * Rejects symlink/junction traversals anywhere between `rootAbs` and `destinationAbs`.
 * Uses `lstatSync` on every path component (never `existsSync`, which follows dangling symlinks)
 * so both existing and dangling symlinks fail closed before any read or write.
 */
export function assertNoSymlinkPathWithinRoot(
  rootAbs: string,
  destinationAbs: string,
  code: AiloraErrorCode = 'ERR_AUTH_FORBIDDEN',
): void {
  const rootResolved = resolve(rootAbs);
  const rootStat = lstatOrNull(rootResolved, code);
  if (rootStat) {
    if (rootStat.isSymbolicLink()) {
      throw new AiloraError(code, 'Workspace root resolves to a symlink');
    }
    const realRoot = realpathSync(rootResolved);
    if (realRoot !== rootResolved) {
      throw new AiloraError(code, 'Workspace root resolves through a symlink');
    }
  }
  const destinationResolved = resolve(destinationAbs);
  if (
    destinationResolved !== rootResolved &&
    !destinationResolved.startsWith(`${rootResolved}${sep}`)
  ) {
    throw new AiloraError(code, 'Path escapes workspace root');
  }
  const rel = destinationResolved.slice(rootResolved.length).replace(/^[/\\]+/, '');
  if (!rel) return;
  let cursor = rootResolved;
  for (const part of rel.split(/[/\\]+/)) {
    if (!part) continue;
    cursor = resolve(cursor, part);
    const stat = lstatOrNull(cursor, code);
    if (!stat) continue;
    if (stat.isSymbolicLink()) {
      throw new AiloraError(code, 'Path cannot cross a symbolic link inside the workspace');
    }
  }
}

function ensureSafeDirectoryChain(rootAbs: string, relSegments: readonly string[]): string {
  const rootResolved = resolve(rootAbs);
  if (!existsSync(rootResolved)) {
    mkdirSync(rootResolved, { recursive: true });
  }
  const rootStat = lstatOrNull(rootResolved, 'ERR_AUTH_FORBIDDEN');
  if (!rootStat || rootStat.isSymbolicLink() || !rootStat.isDirectory()) {
    throw new AiloraError('ERR_AUTH_FORBIDDEN', 'Workspace base directory is invalid');
  }
  let cursor = rootResolved;
  for (const segment of relSegments) {
    if (!segment || segment === '.' || segment === '..' || segment.includes('\0')) {
      throw new AiloraError('ERR_AUTH_FORBIDDEN', `Invalid workspace segment "${segment}"`);
    }
    cursor = join(cursor, segment);
    const st = lstatOrNull(cursor, 'ERR_AUTH_FORBIDDEN');
    if (st) {
      if (st.isSymbolicLink() || !st.isDirectory()) {
        throw new AiloraError(
          'ERR_AUTH_FORBIDDEN',
          `Workspace directory "${segment}" cannot be a symlink or regular file`,
        );
      }
    } else {
      mkdirSync(cursor);
      try {
        chmodSync(cursor, 0o770);
      } catch {
        // Non-POSIX platforms ignore POSIX mode bits.
      }
    }
  }
  assertNoSymlinkPathWithinRoot(rootResolved, cursor, 'ERR_AUTH_FORBIDDEN');
  return cursor;
}

export interface SharedWorkspaceLayout {
  readonly dataDirAbs: string;
  readonly rootAbs: string;
  readonly rootRel: typeof SHARED_WORKSPACE_ROOT_DIR;
  readonly subdirs: Readonly<Record<SharedWorkspaceSubdir, string>>;
  readonly toolOutputsAbs: string;
  readonly mediaScratchAbs: string;
  readonly legacyTasksAbs: string;
  /** Single canonical host plugin/skill store (`<dataDir>/workspace/plugins`). Never `workspace/skills/`. */
  readonly canonicalSkillsStoreAbs: string;
}

/**
 * Resolves the single canonical host plugin/skill store root (`<dataDir>/workspace/plugins`).
 * ADR-0123 Revision 3 explicitly forbids a duplicate `<dataDir>/workspace/skills/` directory.
 */
export function resolveCanonicalSkillsStoreRoot(dataDir: string): string {
  return resolve(dataDir, SHARED_WORKSPACE_ROOT_DIR, 'plugins');
}

/**
 * Detects whether a raw relative/absolute path targets the canonical host plugin/skill store
 * or its read-only sandbox mount (`/skills`, `$AILORA_SKILLS_DIR`, `workspace/plugins`, `plugins`).
 */
export function isCanonicalSkillsStoreTarget(dataDir: string, rawPath: string): boolean {
  const trimmed = rawPath.trim();
  if (!trimmed) return false;
  const normalized = trimmed.replace(/\\/g, '/');
  if (
    normalized === '/skills' ||
    normalized.startsWith('/skills/') ||
    normalized.includes('$AILORA_SKILLS_DIR') ||
    normalized.includes('${AILORA_SKILLS_DIR}')
  ) {
    return true;
  }
  const stripped = normalized.replace(/^\.\//, '').replace(/^\/+/, '').toLowerCase();
  if (
    stripped === 'plugins' ||
    stripped.startsWith('plugins/') ||
    stripped === 'workspace/plugins' ||
    stripped.startsWith('workspace/plugins/') ||
    stripped === 'plugin-data' ||
    stripped.startsWith('plugin-data/') ||
    stripped === 'workspace/plugin-data' ||
    stripped.startsWith('workspace/plugin-data/')
  ) {
    return true;
  }
  const canonicalPluginsAbs = resolveCanonicalSkillsStoreRoot(dataDir);
  const topPluginsAbs = resolve(dataDir, 'plugins');
  const candidateAbs = isAbsolute(trimmed)
    ? resolve(trimmed)
    : resolve(dataDir, SHARED_WORKSPACE_ROOT_DIR, stripped);
  for (const protectedRoot of [canonicalPluginsAbs, topPluginsAbs]) {
    if (candidateAbs === protectedRoot || candidateAbs.startsWith(`${protectedRoot}${sep}`)) {
      return true;
    }
  }
  return false;
}

/**
 * Pre-creates `<dataDir>/workspace/plugins` and `<dataDir>/workspace/plugin-data` (`0o700`) so
 * Linux `bwrap` / `@anthropic-ai/sandbox-runtime` always mounts clean `--tmpfs` over existing
 * directories instead of creating 0-byte regular file placeholders that race with `manage_plugins`.
 */
export function ensureWorkspacePluginBarrierDirs(dataDir: string): {
  readonly pluginsDir: string;
  readonly pluginDataDir: string;
} {
  const dataDirAbs = resolve(dataDir);
  const rootAbs = ensureSafeDirectoryChain(dataDirAbs, [SHARED_WORKSPACE_ROOT_DIR]);
  const ensurePrivateDir = (segment: string): string => {
    const target = join(rootAbs, segment);
    const st = lstatOrNull(target, 'ERR_AUTH_FORBIDDEN');
    if (st) {
      if (st.isSymbolicLink() || !st.isDirectory()) {
        throw new AiloraError(
          'ERR_AUTH_FORBIDDEN',
          `Workspace directory "${segment}" cannot be a symlink or regular file`,
        );
      }
      return target;
    }
    mkdirSync(target, { mode: 0o700 });
    try {
      chmodSync(target, 0o700);
    } catch {
      // Non-POSIX platforms ignore POSIX mode bits.
    }
    return target;
  };
  return {
    pluginsDir: ensurePrivateDir('plugins'),
    pluginDataDir: ensurePrivateDir('plugin-data'),
  };
}

/**
 * Initializes the canonical `<dataDir>/workspace/` directory layout matching Stage 0.2
 * `SHARED_WORKSPACE_SUBDIRS = ['tools', 'projects', 'files', 'goals', 'agents', 'runs', '.scratch']`
 * plus `.scratch/tool-outputs`, `.scratch/media`, and `0o700` `plugins`/`plugin-data` barrier dirs.
 * NEVER creates a duplicate `<dataDir>/workspace/skills/` directory.
 */
export function ensureSharedWorkspaceLayout(dataDir: string): SharedWorkspaceLayout {
  const dataDirAbs = resolve(dataDir);
  const rootAbs = ensureSafeDirectoryChain(dataDirAbs, [SHARED_WORKSPACE_ROOT_DIR]);
  const subdirMap = {} as Record<SharedWorkspaceSubdir, string>;
  for (const sub of SHARED_WORKSPACE_SUBDIRS) {
    subdirMap[sub] = ensureSafeDirectoryChain(rootAbs, [sub]);
  }
  const toolOutputsAbs = ensureSafeDirectoryChain(
    rootAbs,
    SHARED_WORKSPACE_TOOL_OUTPUTS_REL.split('/'),
  );
  const mediaScratchAbs = ensureSafeDirectoryChain(
    rootAbs,
    SHARED_WORKSPACE_MEDIA_SCRATCH_REL.split('/'),
  );
  ensureWorkspacePluginBarrierDirs(dataDirAbs);
  return {
    dataDirAbs,
    rootAbs,
    rootRel: SHARED_WORKSPACE_ROOT_DIR,
    subdirs: Object.freeze(subdirMap),
    toolOutputsAbs,
    mediaScratchAbs,
    legacyTasksAbs: resolve(dataDirAbs, SHARED_WORKSPACE_LEGACY_TASKS_DIR),
    canonicalSkillsStoreAbs: resolveCanonicalSkillsStoreRoot(dataDirAbs),
  };
}

/** Alias for `ensureSharedWorkspaceLayout`. */
export const initSharedWorkspace = ensureSharedWorkspaceLayout;

export interface ResolvedSharedWorkspacePath {
  readonly absPath: string;
  /** Path relative to `<dataDir>/workspace/` (empty string for workspace root). */
  readonly workspaceRelPath: string;
  /** Path relative to `<dataDir>/` (e.g. `workspace/projects/app.ts`). */
  readonly dataRelPath: string;
}

/**
 * Resolves a path strictly inside `<dataDir>/workspace/`, rejecting path traversal,
 * null bytes, absolute/drive paths, symlink escapes, secret segments, and canonical
 * host plugin/skill store paths (`workspace/plugins`, `workspace/plugin-data`).
 */
export function resolveWorkspacePath(
  dataDir: string,
  relPath: string,
  options: {
    readonly allowRoot?: boolean | undefined;
    readonly acceptWorkspacePrefix?: boolean | undefined;
  } = {},
): ResolvedSharedWorkspacePath {
  if (typeof relPath !== 'string' || relPath.includes('\0')) {
    throw new AiloraError('ERR_AUTH_FORBIDDEN', 'Invalid workspace path', {
      details: { reason_code: 'workspace_path_outside' },
    });
  }
  const rawClean = relPath.replace(/\\/g, '/').trim();
  if (isAbsolute(relPath) || rawClean.startsWith('/') || /^[a-zA-Z]:/.test(rawClean)) {
    throw new AiloraError('ERR_AUTH_FORBIDDEN', 'Workspace paths must be relative', {
      details: { reason_code: 'workspace_path_outside' },
    });
  }
  if (rawClean.includes(':')) {
    throw new AiloraError('ERR_AUTH_FORBIDDEN', 'Workspace paths cannot contain colon separators', {
      details: { reason_code: 'workspace_path_outside' },
    });
  }
  const rawSegments = rawClean.split('/');
  if (rawSegments.includes('..')) {
    throw new AiloraError('ERR_AUTH_FORBIDDEN', 'Path traversal outside workspace is forbidden', {
      details: { reason_code: 'workspace_path_outside' },
    });
  }

  let normalized = rawClean.replace(/^(?:\.\/)+/, '').replace(/(?:\/+\.?)+$/, '');
  if (normalized === '.') normalized = '';
  if (options.acceptWorkspacePrefix !== false) {
    const normalizedLower = normalized.toLowerCase();
    if (normalizedLower === SHARED_WORKSPACE_ROOT_DIR) {
      normalized = '';
    } else if (normalizedLower.startsWith(`${SHARED_WORKSPACE_ROOT_DIR}/`)) {
      normalized = normalized.slice(SHARED_WORKSPACE_ROOT_DIR.length + 1);
    }
  }

  if (!normalized && !options.allowRoot) {
    throw new AiloraError('ERR_AUTH_FORBIDDEN', 'A concrete workspace relative path is required', {
      details: { reason_code: 'workspace_path_outside' },
    });
  }

  const dataRelPath = normalized
    ? `${SHARED_WORKSPACE_ROOT_DIR}/${normalized}`
    : SHARED_WORKSPACE_ROOT_DIR;
  if (isBlockedFsPath(dataRelPath) || hasBlockedFsSegment(normalized)) {
    throw new AiloraError('ERR_AUTH_FORBIDDEN', 'Protected path cannot be accessed', {
      details: { reason_code: 'protected_path_forbidden' },
    });
  }

  const safe = resolveSafeDataPath(dataDir, dataRelPath);
  const workspaceRootAbs = resolve(dataDir, SHARED_WORKSPACE_ROOT_DIR);
  assertNoSymlinkPathWithinRoot(workspaceRootAbs, safe.absPath, 'ERR_AUTH_FORBIDDEN');

  const relFromWs = relative(workspaceRootAbs, safe.absPath).replace(/\\/g, '/');
  if (
    relFromWs.startsWith('..') ||
    isAbsolute(relFromWs) ||
    relFromWs.split('/').includes('..') ||
    (!options.allowRoot && !relFromWs)
  ) {
    throw new AiloraError('ERR_AUTH_FORBIDDEN', 'Resolved path escapes shared workspace root', {
      details: { reason_code: 'workspace_path_outside' },
    });
  }
  return {
    absPath: safe.absPath,
    workspaceRelPath: relFromWs === '.' ? '' : relFromWs,
    dataRelPath:
      relFromWs && relFromWs !== '.'
        ? `${SHARED_WORKSPACE_ROOT_DIR}/${relFromWs}`
        : SHARED_WORKSPACE_ROOT_DIR,
  };
}

/**
 * Resolves a concrete local skill/plugin directory strictly inside `dataDir` while aligning
 * with ADR-0123's persistent shared workspace root (`<dataDir>/workspace/`):
 * - Accepts workspace-relative paths (`files/my-skill`, `home/my-skill`, `workspace/files/my-skill`)
 * - Accepts sandbox virtual mount paths (`/workspace/files/my-skill`)
 * - Preserves compatibility with concrete legacy `<dataDir>/<subdir>` and host-absolute
 *   subdirectories strictly inside `dataDir`
 * - Always rejects root directories (`<dataDir>`, `<dataDir>/workspace`, `.`, `/workspace`),
 *   traversal (`..`), Windows drive-relative paths (`C:foo`), symlinks, and protected subtrees
 *   (`vault`, `workspace/plugins`, `workspace/plugin-data`, etc.)
 */
export function resolveSafePluginDirectoryPath(
  dataDir: string,
  rawDirPath: string,
): { readonly absPath: string; readonly relPosix: string } {
  const trimmed = rawDirPath.trim();
  if (!trimmed || trimmed.includes('\0')) {
    throw new AiloraError('ERR_VALIDATION', 'Invalid plugin/skill directory path');
  }
  const posixTrimmed = trimmed.replace(/\\/g, '/');

  // Reject Windows drive-relative paths like `C:foo` or `D:files/bar`.
  if (/^[A-Za-z]:(?![\\/])/.test(trimmed)) {
    throw new AiloraError(
      'ERR_AUTH_FORBIDDEN',
      'Plugin/skill directory must stay inside the workspace data directory',
      { details: { reason_code: 'workspace_path_outside' } },
    );
  }

  const requireConcreteDataPath = (
    relUnderDataDir: string,
  ): { readonly absPath: string; readonly relPosix: string } => {
    const safe = resolveSafeDataPath(dataDir, relUnderDataDir);
    const cleanRel = safe.relPosix.replace(/^\/+/, '').replace(/(?:\/+\.?)+$/, '');
    const cleanLower = cleanRel.toLowerCase();
    if (!cleanRel || cleanLower === SHARED_WORKSPACE_ROOT_DIR) {
      throw new AiloraError(
        'ERR_AUTH_FORBIDDEN',
        'A concrete plugin/skill subdirectory is required (root directories are forbidden)',
        { details: { reason_code: 'workspace_path_outside' } },
      );
    }
    if (cleanLower.startsWith(`${SHARED_WORKSPACE_ROOT_DIR}/`)) {
      const subRel = cleanRel.slice(SHARED_WORKSPACE_ROOT_DIR.length + 1);
      const ws = resolveWorkspacePath(dataDir, subRel, {
        allowRoot: false,
        acceptWorkspacePrefix: false,
      });
      return { absPath: ws.absPath, relPosix: ws.dataRelPath };
    }
    return { absPath: safe.absPath, relPosix: cleanRel };
  };

  // 1. Absolute host path OR POSIX sandbox virtual mount path (`/workspace/...`).
  if (isAbsolute(trimmed) || posixTrimmed.startsWith('/')) {
    const rootResolved = resolve(dataDir);
    const candidateResolved = resolve(trimmed);
    const rootCmp = process.platform === 'win32' ? rootResolved.toLowerCase() : rootResolved;
    const candCmp =
      process.platform === 'win32' ? candidateResolved.toLowerCase() : candidateResolved;
    const rootPrefix = rootCmp.endsWith(sep) ? rootCmp : `${rootCmp}${sep}`;
    const origPrefixLen = rootResolved.endsWith(sep)
      ? rootResolved.length
      : rootResolved.length + 1;
    if (candCmp === rootCmp) {
      throw new AiloraError(
        'ERR_AUTH_FORBIDDEN',
        'A concrete plugin/skill subdirectory is required (root directories are forbidden)',
        { details: { reason_code: 'workspace_path_outside' } },
      );
    }
    if (candCmp.startsWith(rootPrefix)) {
      const rel = candidateResolved.slice(origPrefixLen);
      return requireConcreteDataPath(rel);
    }
    const posixLower = posixTrimmed.toLowerCase();
    if (posixLower === '/workspace' || posixLower.startsWith('/workspace/')) {
      const subRel = posixTrimmed.slice('/workspace'.length).replace(/^\/+/, '');
      const ws = resolveWorkspacePath(dataDir, subRel, {
        allowRoot: false,
        acceptWorkspacePrefix: false,
      });
      return { absPath: ws.absPath, relPosix: ws.dataRelPath };
    }
    throw new AiloraError(
      'ERR_AUTH_FORBIDDEN',
      'Plugin/skill directory must stay inside the workspace data directory',
      { details: { reason_code: 'workspace_path_outside' } },
    );
  }

  // 2. Relative path:
  //    (a) Reject root markers (`.`, `workspace`, `Workspace`, `Workspace/.`) and route explicit
  //        `workspace/...` (case-insensitively) strictly to `<dataDir>/workspace/...` so
  //        `<dataDir>/workspace/workspace/...` can never shadow it on Windows/macOS.
  const strippedRel = posixTrimmed.replace(/^(?:\.\/)+/, '').replace(/(?:\/+\.?)+$/, '');
  const strippedLower = strippedRel.toLowerCase();
  if (strippedRel === '' || strippedRel === '.' || strippedLower === SHARED_WORKSPACE_ROOT_DIR) {
    throw new AiloraError(
      'ERR_AUTH_FORBIDDEN',
      'A concrete plugin/skill subdirectory is required (root directories are forbidden)',
      { details: { reason_code: 'workspace_path_outside' } },
    );
  }
  if (strippedLower.startsWith(`${SHARED_WORKSPACE_ROOT_DIR}/`)) {
    const subRel = strippedRel.slice(SHARED_WORKSPACE_ROOT_DIR.length + 1);
    const ws = resolveWorkspacePath(dataDir, subRel, {
      allowRoot: false,
      acceptWorkspacePrefix: false,
    });
    return { absPath: ws.absPath, relPosix: ws.dataRelPath };
  }

  //    (b) Workspace-relative path (e.g. `files/ws-calc`, `home/my-skill`): validate strictly under
  //        `<dataDir>/workspace/` first so workspace subdirs like `home/` or `logs/` work cleanly
  //        while `workspace/plugins`, `workspace/plugin-data`, `vault`, symlinks, and `..` fail closed.
  const ws = resolveWorkspacePath(dataDir, strippedRel, {
    allowRoot: false,
    acceptWorkspacePrefix: false,
  });
  if (existsSync(ws.absPath)) {
    return { absPath: ws.absPath, relPosix: ws.dataRelPath };
  }

  //    (c) Legacy compatibility fallback for concrete `<dataDir>/<subdir>` directories (e.g.
  //        pre-ADR-0123 fixtures), strictly enforcing `<dataDir>` root denylist (blocking
  //        `<dataDir>/home`, `<dataDir>/logs`, `<dataDir>/vault`, `<dataDir>/plugins`, etc.).
  try {
    const direct = requireConcreteDataPath(strippedRel);
    if (existsSync(direct.absPath)) {
      return direct;
    }
  } catch {
    // Keep validated workspace target when legacy `<dataDir>/<rel>` is blocked at root.
  }
  return { absPath: ws.absPath, relPosix: ws.dataRelPath };
}

/**
 * Resolves a legacy `<dataDir>/tasks/<run-id>/...` path for read-only historical inspection.
 * Never permits traversal outside `<dataDir>/tasks/` or symlink escapes.
 */
export function resolveLegacyTaskPathReadOnly(
  dataDir: string,
  relPath: string,
): { readonly absPath: string; readonly relPosix: string } {
  const cleaned = relPath.replace(/\\/g, '/').trim().replace(/^\.\//, '').replace(/^\/+/, '');
  const withPrefix = cleaned.startsWith(`${SHARED_WORKSPACE_LEGACY_TASKS_DIR}/`)
    ? cleaned
    : `${SHARED_WORKSPACE_LEGACY_TASKS_DIR}/${cleaned}`;
  if (withPrefix.split('/').includes('..') || withPrefix.includes('\0')) {
    throw new AiloraError('ERR_AUTH_FORBIDDEN', 'Legacy task path traversal is forbidden', {
      details: { reason_code: 'workspace_path_outside' },
    });
  }
  const safe = resolveSafeDataPath(dataDir, withPrefix);
  const tasksRoot = resolve(dataDir, SHARED_WORKSPACE_LEGACY_TASKS_DIR);
  assertNoSymlinkPathWithinRoot(tasksRoot, safe.absPath, 'ERR_AUTH_FORBIDDEN');
  return safe;
}

/** Validates whether a `workspace_subdir` targets a safe shared workspace directory. */
export function isSafeSharedWorkspaceSubdir(subdir: string): boolean {
  const trimmed = subdir.trim().replace(/\\/g, '/').replace(/\/+$/, '');
  if (!trimmed || trimmed.includes('\0') || trimmed.includes('..') || trimmed.includes(':')) {
    return false;
  }
  if (trimmed === SHARED_WORKSPACE_ROOT_DIR) return true;
  if (!trimmed.startsWith(`${SHARED_WORKSPACE_ROOT_DIR}/`)) return false;
  if (isBlockedFsPath(trimmed)) return false;
  const segments = trimmed.split('/');
  if (segments.some((seg) => !seg || seg === '.' || seg === '..')) return false;
  return true;
}

/** Parses `workspace/goals/<goal-id>(/<relPath>)` destinations for Goal capability boundaries. */
export function parseSharedGoalWorkspacePath(
  subdir: string,
): { readonly goalId: string; readonly relativePath?: string | undefined } | null {
  const trimmed = subdir.trim().replace(/\\/g, '/').replace(/^\/+/, '').replace(/\/+$/, '');
  const prefix = `${SHARED_WORKSPACE_ROOT_DIR}/${SHARED_WORKSPACE_GOALS_DIR}/`;
  if (!trimmed.startsWith(prefix)) return null;
  const rest = trimmed.slice(prefix.length);
  const slash = rest.indexOf('/');
  const goalId = slash >= 0 ? rest.slice(0, slash) : rest;
  if (!GOAL_ID_RE.test(goalId)) return null;
  const relativePath = slash >= 0 ? rest.slice(slash + 1) : undefined;
  return { goalId, ...(relativePath ? { relativePath } : {}) };
}

export interface AllocatedSubagentRunCwd {
  readonly absPath: string;
  readonly dirName: string;
  /** Relative to `<dataDir>/workspace/` (`runs/<slug>-<shortId>`). */
  readonly workspaceRelPath: string;
  /** Relative to `<dataDir>/` (`workspace/runs/<slug>-<shortId>`). */
  readonly dataRelPath: string;
}

function sanitizeSubagentSlug(raw: string): string {
  const cleaned = raw
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9_-]+/g, '-')
    .replace(/^[-_]+|[-_]+$/g, '')
    .slice(0, 32);
  return cleaned || 'subagent';
}

function deriveRunShortId(runId: string): string {
  const stripped = runId.trim().replace(/^run[_-]?/i, '');
  const alnum = stripped.replace(/[^a-zA-Z0-9]/g, '').toLowerCase();
  if (alnum.length >= 8) return alnum.slice(0, 12);
  if (alnum.length > 0) return alnum;
  return createHash('sha256')
    .update(runId || randomUUID(), 'utf8')
    .digest('hex')
    .slice(0, 10);
}

/**
 * Allocates and creates a traversal-proof default working directory for a subagent under
 * `<dataDir>/workspace/runs/<slug>-<shortId>/`.
 */
export function allocateSubagentRunCwd(
  dataDir: string,
  nameOrSlug: string,
  runId: string,
): AllocatedSubagentRunCwd {
  if (!runId || !runId.trim() || runId.includes('\0')) {
    throw new AiloraError('ERR_VALIDATION', 'runId is required to allocate subagent workspace cwd');
  }
  const layout = ensureSharedWorkspaceLayout(dataDir);
  const slug = sanitizeSubagentSlug(nameOrSlug);
  const shortId = deriveRunShortId(runId);
  const dirName = `${slug}-${shortId}`;
  const workspaceRelPath = `runs/${dirName}`;
  const resolved = resolveWorkspacePath(dataDir, workspaceRelPath, {
    acceptWorkspacePrefix: false,
  });
  ensureSafeDirectoryChain(layout.subdirs.runs, [dirName]);
  return {
    absPath: resolved.absPath,
    dirName,
    workspaceRelPath,
    dataRelPath: resolved.dataRelPath,
  };
}

/** Resolves a deterministic spill path under `<dataDir>/workspace/.scratch/tool-outputs/`. */
export function resolveToolOutputSpillPath(
  dataDir: string,
  toolName: string,
  contentSha8: string,
): { readonly absPath: string; readonly workspaceRelPath: string; readonly dataRelPath: string } {
  ensureSharedWorkspaceLayout(dataDir);
  const safeTool = toolName.replace(/[^a-z0-9_-]/gi, '_').slice(0, 32) || 'tool';
  const safeHash = contentSha8.replace(/[^a-f0-9]/gi, '').slice(0, 16) || '00000000';
  const workspaceRelPath = `${SHARED_WORKSPACE_TOOL_OUTPUTS_REL}/${safeTool}-${safeHash}.txt`;
  const resolved = resolveWorkspacePath(dataDir, workspaceRelPath, {
    acceptWorkspacePrefix: false,
  });
  return {
    absPath: resolved.absPath,
    workspaceRelPath: resolved.workspaceRelPath,
    dataRelPath: resolved.dataRelPath,
  };
}

/** Resolves a scratch media file path under `<dataDir>/workspace/.scratch/media/`. */
export function resolveMediaScratchPath(
  dataDir: string,
  filename: string,
): { readonly absPath: string; readonly workspaceRelPath: string; readonly dataRelPath: string } {
  ensureSharedWorkspaceLayout(dataDir);
  const safeName = filename
    .trim()
    .replace(/[^a-zA-Z0-9._-]+/g, '_')
    .replace(/^\.+/, '');
  if (!safeName || safeName.includes('..')) {
    throw new AiloraError('ERR_VALIDATION', 'Invalid media scratch filename');
  }
  const workspaceRelPath = `${SHARED_WORKSPACE_MEDIA_SCRATCH_REL}/${safeName}`;
  const resolved = resolveWorkspacePath(dataDir, workspaceRelPath, {
    acceptWorkspacePrefix: false,
  });
  return {
    absPath: resolved.absPath,
    workspaceRelPath: resolved.workspaceRelPath,
    dataRelPath: resolved.dataRelPath,
  };
}

/** Resolves the custom subagent template directory `<dataDir>/workspace/agents/`. */
export function resolveWorkspaceAgentsDir(dataDir: string): string {
  return ensureSharedWorkspaceLayout(dataDir).subdirs[SHARED_WORKSPACE_AGENTS_DIR];
}

/**
 * Returns true if a subagent run directory under `workspace/runs/<dir>` holds an active
 * git worktree marker (`.ailora-worktree.json`) or a `wt/.git` worktree pointer file.
 * Used by Steward housekeeping so active worktrees are never pruned.
 */
export function hasActiveGitWorktreeMarker(runDirAbs: string): boolean {
  try {
    const markerPath = join(runDirAbs, SUBAGENT_WORKTREE_MARKER_FILE);
    const markerStat = lstatOrNull(markerPath, 'ERR_AUTH_FORBIDDEN');
    if (markerStat && markerStat.isFile() && !markerStat.isSymbolicLink()) {
      return true;
    }
    const wtGitPath = join(runDirAbs, 'wt', '.git');
    const wtGitStat = lstatOrNull(wtGitPath, 'ERR_AUTH_FORBIDDEN');
    if (
      wtGitStat &&
      !wtGitStat.isSymbolicLink() &&
      (wtGitStat.isFile() || wtGitStat.isDirectory())
    ) {
      return true;
    }
  } catch {
    // Fail-safe: unreadable marker is treated conservatively by caller if needed.
  }
  return false;
}

export interface ProjectedGoalWorkspaceResult {
  readonly goal_id: string;
  readonly rev: number;
  readonly projectionDirAbs: string;
  readonly workspaceRelDir: string;
  readonly dataRelDir: string;
  readonly projectedFiles: readonly string[];
  readonly removedStaleFiles: readonly string[];
}

function validateGoalProjectionRelPath(raw: string): string {
  if (!raw || raw.includes('\0') || raw.includes('\\') || raw.includes(':')) {
    throw new AiloraError('ERR_VALIDATION', `Invalid Goal file path "${raw}"`);
  }
  if (raw.startsWith('/') || raw.endsWith('/')) {
    throw new AiloraError('ERR_VALIDATION', `Goal file path must be relative: "${raw}"`);
  }
  const segs = raw.split('/');
  if (segs.some((seg) => !seg || seg === '.' || seg === '..')) {
    throw new AiloraError('ERR_VALIDATION', `Invalid Goal file path segments: "${raw}"`);
  }
  return raw;
}

function atomicWriteFileNoFollow(targetAbs: string, data: Buffer, projectionRootAbs: string): void {
  assertNoSymlinkPathWithinRoot(projectionRootAbs, targetAbs, 'ERR_AUTH_FORBIDDEN');
  mkdirSync(dirname(targetAbs), { recursive: true });
  const existing = lstatOrNull(targetAbs, 'ERR_AUTH_FORBIDDEN');
  if (existing && (existing.isSymbolicLink() || !existing.isFile())) {
    throw new AiloraError(
      'ERR_AUTH_FORBIDDEN',
      'Goal projection target cannot overwrite a symlink or directory',
    );
  }
  const tmpPath = `${targetAbs}.${randomUUID().slice(0, 8)}.tmp`;
  try {
    writeFileSync(tmpPath, data, { flag: 'wx' });
    renameSync(tmpPath, targetAbs);
  } catch (err) {
    try {
      rmSync(tmpPath, { force: true });
    } catch {
      // ignore temp cleanup failure
    }
    throw err;
  }
}

function pruneStaleProjectedFiles(
  projectionRootAbs: string,
  expectedRelPaths: ReadonlySet<string>,
): string[] {
  const removed: string[] = [];
  const visit = (absDir: string, relDir: string): void => {
    let entries;
    try {
      entries = readdirSync(absDir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const ent of entries) {
      const abs = join(absDir, ent.name);
      const rel = relDir ? `${relDir}/${ent.name}` : ent.name;
      const st = lstatOrNull(abs, 'ERR_AUTH_FORBIDDEN');
      if (!st) continue;
      if (st.isSymbolicLink()) {
        try {
          rmSync(abs, { force: true });
          removed.push(rel);
        } catch {
          // ignore
        }
        continue;
      }
      if (st.isDirectory()) {
        visit(abs, rel);
        try {
          if (readdirSync(abs).length === 0) rmdirSync(abs);
        } catch {
          // non-empty directory stays
        }
        continue;
      }
      if (st.isFile() && !expectedRelPaths.has(rel)) {
        try {
          rmSync(abs, { force: true });
          removed.push(rel);
        } catch {
          // ignore
        }
      }
    }
  };
  visit(projectionRootAbs, '');
  return removed.sort();
}

/**
 * Projects a Goal's current (or specified) CAS revision from `goal_workspaces`/`goal_files`/
 * `data/goals/<goal-id>/blobs/<sha256>` + `goal_workspace_readme` (`AILORA_README.md`) into
 * `<dataDir>/workspace/goals/<goal-id>/` inside the single shared workspace tree.
 *
 * Preserves the underlying atomic CAS rollback, conflict diff, `AILORA_README.md`, and
 * `workspace_search_fts` intact as the authoritative source of truth.
 */
export function projectGoalWorkspaceToSharedDir(
  db: DatabaseSync,
  dataDir: string,
  input: { readonly goalId: string; readonly rev?: number | undefined },
): ProjectedGoalWorkspaceResult {
  if (!GOAL_ID_RE.test(input.goalId)) {
    throw new AiloraError('ERR_VALIDATION', `Invalid goalId "${input.goalId}"`);
  }
  const goalRow = db.prepare('SELECT id FROM goals WHERE id = ?').get(input.goalId) as
    { id: string } | undefined;
  if (!goalRow) {
    throw new AiloraError('ERR_NOT_FOUND', `Goal "${input.goalId}" not found`);
  }
  const wsRow = db
    .prepare('SELECT head_rev FROM goal_workspaces WHERE goal_id = ?')
    .get(input.goalId) as { head_rev: number } | undefined;
  const targetRev = input.rev ?? wsRow?.head_rev ?? 0;

  const layout = ensureSharedWorkspaceLayout(dataDir);
  const projectionDirAbs = ensureSafeDirectoryChain(layout.subdirs[SHARED_WORKSPACE_GOALS_DIR], [
    input.goalId,
  ]);
  const workspaceRelDir = `${SHARED_WORKSPACE_GOALS_DIR}/${input.goalId}`;
  const dataRelDir = `${SHARED_WORKSPACE_ROOT_DIR}/${workspaceRelDir}`;

  const fileRows =
    targetRev > 0
      ? (db
          .prepare(
            `SELECT path, blob_sha256, bytes FROM goal_files
             WHERE goal_id = ? AND rev = ? ORDER BY path ASC`,
          )
          .all(input.goalId, targetRev) as Array<{
          path: string;
          blob_sha256: string;
          bytes: number;
        }>)
      : [];

  const expectedRelPaths = new Set<string>();
  const projectedFiles: string[] = [];
  const dataRootAbs = resolve(dataDir);

  for (const row of fileRows) {
    const cleanRel = validateGoalProjectionRelPath(row.path);
    if (!SHA256_RE.test(row.blob_sha256)) {
      throw new AiloraError('ERR_TX_INVARIANT', `Invalid Goal CAS blob digest for "${cleanRel}"`);
    }
    const blobAbs = resolve(dataRootAbs, 'data', 'goals', input.goalId, 'blobs', row.blob_sha256);
    assertNoSymlinkPathWithinRoot(dataRootAbs, blobAbs, 'ERR_AUTH_FORBIDDEN');
    if (!existsSync(blobAbs)) {
      throw new AiloraError('ERR_NOT_FOUND', `Goal CAS blob missing for "${cleanRel}"`);
    }
    const bytes = readFileSync(blobAbs);
    const actualSha = createHash('sha256').update(bytes).digest('hex');
    if (actualSha !== row.blob_sha256 || bytes.byteLength !== row.bytes) {
      throw new AiloraError(
        'ERR_TX_INVARIANT',
        `Goal CAS blob integrity mismatch for "${cleanRel}"`,
      );
    }
    const targetAbs = resolve(projectionDirAbs, cleanRel);
    atomicWriteFileNoFollow(targetAbs, bytes, projectionDirAbs);
    expectedRelPaths.add(cleanRel);
    projectedFiles.push(cleanRel);
  }

  // Project managed AILORA_README.md when present and not shadowed by a user-committed file.
  if (!expectedRelPaths.has(MANAGED_README_FILENAME)) {
    const readmeRow = db
      .prepare(
        `SELECT path, rev, content_md, content_sha256, bytes
         FROM goal_workspace_readme WHERE goal_id = ?`,
      )
      .get(input.goalId) as
      | {
          path: string;
          rev: number;
          content_md: string;
          content_sha256: string;
          bytes: number;
        }
      | undefined;
    if (readmeRow && readmeRow.rev === targetRev && readmeRow.path === MANAGED_README_FILENAME) {
      const readmeBuf = Buffer.from(readmeRow.content_md, 'utf8');
      const targetAbs = resolve(projectionDirAbs, MANAGED_README_FILENAME);
      atomicWriteFileNoFollow(targetAbs, readmeBuf, projectionDirAbs);
      expectedRelPaths.add(MANAGED_README_FILENAME);
      projectedFiles.push(MANAGED_README_FILENAME);
    }
  }

  const removedStaleFiles = pruneStaleProjectedFiles(projectionDirAbs, expectedRelPaths);
  projectedFiles.sort();

  return {
    goal_id: input.goalId,
    rev: targetRev,
    projectionDirAbs,
    workspaceRelDir,
    dataRelDir,
    projectedFiles,
    removedStaleFiles,
  };
}

/** Projects all active Goals (that have a workspace or managed README) into `workspace/goals/<id>/`. */
export function syncAllActiveGoalWorkspaces(
  db: DatabaseSync,
  dataDir: string,
): readonly ProjectedGoalWorkspaceResult[] {
  ensureSharedWorkspaceLayout(dataDir);
  const rows = db
    .prepare(
      `SELECT DISTINCT g.id FROM goals g
       LEFT JOIN goal_workspaces w ON w.goal_id = g.id
       LEFT JOIN goal_workspace_readme r ON r.goal_id = g.id
       WHERE g.status = 'active' AND (w.goal_id IS NOT NULL OR r.goal_id IS NOT NULL)
       ORDER BY g.id ASC`,
    )
    .all() as Array<{ id: string }>;
  const results: ProjectedGoalWorkspaceResult[] = [];
  for (const row of rows) {
    results.push(projectGoalWorkspaceToSharedDir(db, dataDir, { goalId: row.id }));
  }
  return results;
}

/** Safely removes a Goal's projected directory `<dataDir>/workspace/goals/<goal-id>/`. */
export function removeGoalWorkspaceProjection(dataDir: string, goalId: string): boolean {
  if (!GOAL_ID_RE.test(goalId)) return false;
  const goalsDir = resolve(dataDir, SHARED_WORKSPACE_ROOT_DIR, SHARED_WORKSPACE_GOALS_DIR);
  const targetAbs = resolve(goalsDir, goalId);
  if (!targetAbs.startsWith(`${goalsDir}${sep}`)) return false;
  const st = lstatOrNull(targetAbs, 'ERR_AUTH_FORBIDDEN');
  if (!st || st.isSymbolicLink() || !st.isDirectory()) return false;
  rmSync(targetAbs, { recursive: true, force: true });
  return true;
}

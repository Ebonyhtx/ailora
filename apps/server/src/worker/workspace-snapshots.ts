import { createHash, randomUUID } from 'node:crypto';
import {
  existsSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  rmdirSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import { dirname, isAbsolute, join, relative, resolve } from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import { AiloraError } from '@ailora/protocol';
import { resolveSafeDataPath } from '../config/workspace-fs.js';
import { appendAuditLog, withImmediateTx } from '../db/index.js';

const SNAPSHOT_DIR_NAME = '.snapshots';
const SNAPSHOT_EXCLUDED_DIRS = new Set([
  SNAPSHOT_DIR_NAME,
  'node_modules',
  '.git',
  '.venv',
  'venv',
  '__pycache__',
  '.scratch',
  'runs',
  'tool-outputs',
]);

const SNAPSHOT_ID_RE = /^[A-Za-z0-9_-]{1,80}$/;
const MAX_LABEL_CHARS = 120;

export interface WorkspaceSnapshotFile {
  readonly path: string;
  readonly sha256: string;
  readonly bytes: number;
}

export interface WorkspaceSnapshotManifest {
  readonly version: 1;
  readonly snapshot_id: string;
  readonly run_id: string;
  readonly label: string;
  readonly created_at: string;
  readonly files: readonly WorkspaceSnapshotFile[];
}

export interface WorkspaceSnapshot {
  readonly id: string;
  readonly label: string;
  readonly file_count: number;
  readonly bytes: number;
  readonly created_at: string;
  readonly manifest: WorkspaceSnapshotManifest;
}

export interface WorkspaceSnapshotRecord extends WorkspaceSnapshot {
  readonly run_id: string;
}

export interface CreateWorkspaceSnapshotParams {
  readonly db: DatabaseSync;
  readonly dataDir: string;
  readonly workspaceSubdir: string;
  readonly runId: string;
  readonly label?: string | undefined;
}

export interface RestoreWorkspaceSnapshotParams {
  readonly db: DatabaseSync;
  readonly dataDir: string;
  readonly workspaceSubdir: string;
  readonly runId: string;
  readonly snapshotId: string;
}

export interface WorkspaceSnapshotDiff {
  readonly added: string[];
  readonly removed: string[];
  readonly modified: string[];
}

export interface RestoreWorkspaceSnapshotResult {
  readonly restored_files: string[];
  readonly removed_files: string[];
}

interface SnapshotRow {
  readonly id: string;
  readonly run_id: string;
  readonly label: string;
  readonly manifest_json: string;
  readonly file_count: number;
  readonly bytes: number;
  readonly created_at: string;
}

interface WalkedFile {
  readonly rel: string;
  readonly abs: string;
  readonly size: number;
}

function sha256Buffer(data: Uint8Array): string {
  return createHash('sha256').update(data).digest('hex');
}

function isInsideRoot(rootAbs: string, targetAbs: string): boolean {
  const rel = relative(rootAbs, targetAbs);
  if (rel === '') return true;
  if (rel.startsWith('..') || isAbsolute(rel)) return false;
  return true;
}

function resolveWorkspaceRoot(dataDir: string, workspaceSubdir: string): string {
  const safe = resolveSafeDataPath(dataDir, workspaceSubdir);
  mkdirSync(safe.absPath, { recursive: true });
  try {
    lstatSync(safe.absPath);
  } catch {
    throw new AiloraError('ERR_NOT_FOUND', 'Workspace directory is unavailable');
  }
  return safe.absPath;
}

function normalizeManifestPath(raw: string): string | null {
  const replaced = raw.replace(/\\/g, '/').replace(/^\.\//, '').replace(/^\/+/, '');
  if (!replaced || replaced.includes('\0')) return null;
  if (/^[A-Za-z]:/.test(replaced)) return null;
  const parts = replaced.split('/');
  if (parts.some((part) => !part || part === '.' || part === '..')) return null;
  if (parts.some((part) => SNAPSHOT_EXCLUDED_DIRS.has(part))) return null;
  return parts.join('/');
}

function walkWorkspaceFiles(rootAbs: string): WalkedFile[] {
  const files: WalkedFile[] = [];
  const visit = (absDir: string, relDir: string): void => {
    let entries;
    try {
      entries = readdirSync(absDir, { withFileTypes: true });
    } catch {
      return;
    }
    entries.sort((a, b) => a.name.localeCompare(b.name));
    for (const entry of entries) {
      if (SNAPSHOT_EXCLUDED_DIRS.has(entry.name)) continue;
      const abs = join(absDir, entry.name);
      const rel = relDir ? `${relDir}/${entry.name}` : entry.name;
      let st;
      try {
        st = lstatSync(abs);
      } catch {
        continue;
      }
      // Never follow symlinks/junctions: workspace snapshots only copy files physically inside it.
      if (st.isSymbolicLink()) continue;
      if (st.isDirectory()) {
        visit(abs, rel);
      } else if (st.isFile()) {
        files.push({ rel, abs, size: st.size });
      }
    }
  };
  visit(rootAbs, '');
  files.sort((a, b) => a.rel.localeCompare(b.rel));
  return files;
}

function parseManifest(
  raw: string,
  fallback: {
    readonly snapshot_id: string;
    readonly run_id: string;
    readonly label: string;
    readonly created_at: string;
  },
): WorkspaceSnapshotManifest {
  try {
    const parsed = JSON.parse(raw) as unknown;
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
      const obj = parsed as Record<string, unknown>;
      const filesRaw = Array.isArray(obj.files) ? obj.files : [];
      const files: WorkspaceSnapshotFile[] = [];
      for (const item of filesRaw) {
        if (!item || typeof item !== 'object' || Array.isArray(item)) continue;
        const entry = item as Record<string, unknown>;
        if (typeof entry.path !== 'string') continue;
        const normalized = normalizeManifestPath(entry.path);
        if (!normalized) continue;
        const sha = typeof entry.sha256 === 'string' ? entry.sha256 : '';
        const bytes =
          typeof entry.bytes === 'number' && Number.isFinite(entry.bytes) && entry.bytes >= 0
            ? Math.floor(entry.bytes)
            : 0;
        files.push({ path: normalized, sha256: sha, bytes });
      }
      return {
        version: 1,
        snapshot_id: typeof obj.snapshot_id === 'string' ? obj.snapshot_id : fallback.snapshot_id,
        run_id: typeof obj.run_id === 'string' ? obj.run_id : fallback.run_id,
        label: typeof obj.label === 'string' ? obj.label : fallback.label,
        created_at: typeof obj.created_at === 'string' ? obj.created_at : fallback.created_at,
        files,
      };
    }
  } catch {
    // Corrupt manifest falls back to an empty file list below.
  }
  return {
    version: 1,
    snapshot_id: fallback.snapshot_id,
    run_id: fallback.run_id,
    label: fallback.label,
    created_at: fallback.created_at,
    files: [],
  };
}

function rowToRecord(row: SnapshotRow): WorkspaceSnapshotRecord {
  const manifest = parseManifest(row.manifest_json, {
    snapshot_id: row.id,
    run_id: row.run_id,
    label: row.label,
    created_at: row.created_at,
  });
  return {
    id: row.id,
    run_id: row.run_id,
    label: row.label,
    file_count: row.file_count,
    bytes: row.bytes,
    created_at: row.created_at,
    manifest,
  };
}

function loadSnapshotRecord(
  db: DatabaseSync,
  runId: string,
  snapshotId: string,
): WorkspaceSnapshotRecord {
  if (!SNAPSHOT_ID_RE.test(snapshotId)) {
    throw new AiloraError('ERR_VALIDATION', 'Invalid workspace snapshot id');
  }
  const row = db
    .prepare(
      `SELECT id, run_id, label, manifest_json, file_count, bytes, created_at
       FROM workspace_snapshots
       WHERE id = ? AND run_id = ?`,
    )
    .get(snapshotId, runId) as SnapshotRow | undefined;
  if (!row) {
    throw new AiloraError(
      'ERR_NOT_FOUND',
      `Workspace snapshot "${snapshotId}" not found for run "${runId}"`,
    );
  }
  return rowToRecord(row);
}

function assertSafeTargetPath(rootAbs: string, relPosix: string): string {
  const normalized = normalizeManifestPath(relPosix);
  if (!normalized) {
    throw new AiloraError('ERR_AUTH_FORBIDDEN', `Unsafe snapshot path: ${relPosix}`);
  }
  const absPath = resolve(rootAbs, normalized);
  if (!isInsideRoot(rootAbs, absPath)) {
    throw new AiloraError('ERR_AUTH_FORBIDDEN', 'Snapshot path escapes the task workspace');
  }
  const parts = normalized.split('/');
  let current = rootAbs;
  for (let index = 0; index < parts.length - 1; index += 1) {
    const part = parts[index];
    if (!part) continue;
    current = join(current, part);
    if (!existsSync(current)) break;
    const st = lstatSync(current);
    if (st.isSymbolicLink()) {
      throw new AiloraError(
        'ERR_AUTH_FORBIDDEN',
        'Snapshot restore path traverses a symbolic link',
      );
    }
    if (!st.isDirectory()) {
      throw new AiloraError('ERR_VALIDATION', 'Snapshot restore path parent is not a directory');
    }
  }
  return absPath;
}

function atomicWriteBuffer(absPath: string, data: Buffer): void {
  mkdirSync(dirname(absPath), { recursive: true });
  const tmpPath = `${absPath}.tmp-${randomUUID().slice(0, 8)}`;
  writeFileSync(tmpPath, data);
  renameSync(tmpPath, absPath);
}

function pruneEmptyDirs(dirAbs: string, rootAbs: string): void {
  let current = dirAbs;
  while (current !== rootAbs && isInsideRoot(rootAbs, current)) {
    try {
      rmdirSync(current);
    } catch {
      break;
    }
    const parent = dirname(current);
    if (parent === current) break;
    current = parent;
  }
}

/**
 * Captures a lightweight snapshot of the task workspace under
 * `tasks/<runId>/.snapshots/<snapshotId>/` and records its manifest in `workspace_snapshots`.
 * Regular files only; `.snapshots`, `node_modules`, `.git`, `tool-outputs` and symlinks are skipped.
 */
export function createWorkspaceSnapshot(params: CreateWorkspaceSnapshotParams): WorkspaceSnapshot {
  const labelRaw = (params.label ?? 'manual').trim();
  const label = (labelRaw || 'manual').slice(0, MAX_LABEL_CHARS);
  const rootAbs = resolveWorkspaceRoot(params.dataDir, params.workspaceSubdir);
  const snapshotId = `wsnap_${randomUUID().replace(/-/g, '').slice(0, 16)}`;
  const snapshotDir = join(rootAbs, SNAPSHOT_DIR_NAME, snapshotId);
  const filesDir = join(snapshotDir, 'files');
  const createdAt = new Date().toISOString();

  mkdirSync(filesDir, { recursive: true });
  const rootReal = realpathSync(rootAbs);
  const walked = walkWorkspaceFiles(rootAbs);
  const manifestFiles: WorkspaceSnapshotFile[] = [];
  let totalBytes = 0;

  try {
    for (const file of walked) {
      let st;
      try {
        st = lstatSync(file.abs);
      } catch {
        continue;
      }
      if (st.isSymbolicLink() || !st.isFile()) continue;
      let realFile: string;
      try {
        realFile = realpathSync(file.abs);
      } catch {
        continue;
      }
      if (!isInsideRoot(rootReal, realFile)) continue;

      const data = readFileSync(file.abs);
      const destAbs = join(filesDir, file.rel);
      mkdirSync(dirname(destAbs), { recursive: true });
      writeFileSync(destAbs, data);
      manifestFiles.push({
        path: file.rel,
        sha256: sha256Buffer(data),
        bytes: data.byteLength,
      });
      totalBytes += data.byteLength;
    }

    const manifest: WorkspaceSnapshotManifest = {
      version: 1,
      snapshot_id: snapshotId,
      run_id: params.runId,
      label,
      created_at: createdAt,
      files: manifestFiles,
    };
    const manifestJson = JSON.stringify(manifest);
    writeFileSync(join(snapshotDir, 'manifest.json'), manifestJson, 'utf8');

    try {
      withImmediateTx(params.db, () => {
        params.db
          .prepare(
            `INSERT INTO workspace_snapshots
               (id, run_id, label, manifest_json, file_count, bytes, created_at)
             VALUES (?, ?, ?, ?, ?, ?, ?)`,
          )
          .run(
            snapshotId,
            params.runId,
            label,
            manifestJson,
            manifestFiles.length,
            totalBytes,
            createdAt,
          );
      });
    } catch (error) {
      try {
        rmSync(snapshotDir, { recursive: true, force: true });
      } catch {
        // Best-effort cleanup of payload; DB row was not written.
      }
      throw error;
    }

    return {
      id: snapshotId,
      label,
      file_count: manifestFiles.length,
      bytes: totalBytes,
      created_at: createdAt,
      manifest,
    };
  } catch (error) {
    try {
      rmSync(snapshotDir, { recursive: true, force: true });
    } catch {
      // Ignore cleanup failure; preserve original error.
    }
    throw error;
  }
}

export function listWorkspaceSnapshots(db: DatabaseSync, runId: string): WorkspaceSnapshotRecord[] {
  const rows = db
    .prepare(
      `SELECT id, run_id, label, manifest_json, file_count, bytes, created_at
       FROM workspace_snapshots
       WHERE run_id = ?
       ORDER BY created_at DESC, rowid DESC`,
    )
    .all(runId) as unknown as SnapshotRow[];
  return rows.map(rowToRecord);
}

/**
 * Returns the latest snapshot labelled as a pre-mutation checkpoint (if any was recorded).
 */
export function findPreMutationSnapshot(
  db: DatabaseSync,
  runId: string,
): WorkspaceSnapshotRecord | null {
  const snapshots = listWorkspaceSnapshots(db, runId);
  return snapshots.find((snapshot) => /pre[-_ ]?mutation/i.test(snapshot.label.trim())) ?? null;
}

export function diffWorkspaceSnapshot(
  params: RestoreWorkspaceSnapshotParams,
): WorkspaceSnapshotDiff {
  const record = loadSnapshotRecord(params.db, params.runId, params.snapshotId);
  const rootAbs = resolveWorkspaceRoot(params.dataDir, params.workspaceSubdir);
  const manifestMap = new Map<string, string>();
  for (const entry of record.manifest.files) {
    manifestMap.set(entry.path, entry.sha256);
  }

  const current = walkWorkspaceFiles(rootAbs);
  const currentMap = new Map<string, string>();
  for (const file of current) {
    try {
      const data = readFileSync(file.abs);
      currentMap.set(file.rel, sha256Buffer(data));
    } catch {
      // Unreadable workspace files are ignored rather than misreported as removed.
    }
  }

  const added: string[] = [];
  const modified: string[] = [];
  for (const [rel, sha] of currentMap) {
    const previous = manifestMap.get(rel);
    if (previous === undefined) {
      added.push(rel);
    } else if (previous !== sha) {
      modified.push(rel);
    }
  }
  const removed: string[] = [];
  for (const rel of manifestMap.keys()) {
    if (!currentMap.has(rel)) removed.push(rel);
  }

  added.sort();
  removed.sort();
  modified.sort();
  return { added, removed, modified };
}

/**
 * Restores the workspace to the given snapshot: files are preflight-verified against manifest
 * hashes, restored atomically (tmp + rename), and files created after the snapshot are removed.
 * `.snapshots`, `tool-outputs`, `node_modules` and `.git` are left untouched.
 */
export function restoreWorkspaceSnapshot(
  params: RestoreWorkspaceSnapshotParams,
): RestoreWorkspaceSnapshotResult {
  const record = loadSnapshotRecord(params.db, params.runId, params.snapshotId);
  const rootAbs = resolveWorkspaceRoot(params.dataDir, params.workspaceSubdir);
  const snapshotDir = join(rootAbs, SNAPSHOT_DIR_NAME, record.id);
  const filesDir = join(snapshotDir, 'files');
  if (!isInsideRoot(rootAbs, snapshotDir)) {
    throw new AiloraError('ERR_AUTH_FORBIDDEN', 'Snapshot directory escapes workspace');
  }

  const manifestByPath = new Map<string, WorkspaceSnapshotFile>();
  for (const entry of record.manifest.files) {
    manifestByPath.set(entry.path, entry);
  }

  // Preflight: validate paths, read payloads and verify checksums before touching the workspace.
  const payloads = new Map<string, { readonly absPath: string; readonly data: Buffer }>();
  for (const entry of manifestByPath.values()) {
    const targetAbs = assertSafeTargetPath(rootAbs, entry.path);
    const payloadAbs = resolve(filesDir, entry.path);
    if (!isInsideRoot(filesDir, payloadAbs) || !existsSync(payloadAbs)) {
      throw new AiloraError('ERR_NOT_FOUND', `Snapshot payload missing for "${entry.path}"`);
    }
    const data = readFileSync(payloadAbs);
    if (entry.sha256 && sha256Buffer(data) !== entry.sha256) {
      throw new AiloraError(
        'ERR_TX_INVARIANT',
        `Snapshot payload checksum mismatch for "${entry.path}"`,
      );
    }
    payloads.set(entry.path, { absPath: targetAbs, data });
  }

  const currentFiles = walkWorkspaceFiles(rootAbs);
  const manifestPaths = new Set(manifestByPath.keys());

  for (const [rel, payload] of payloads) {
    const targetAbs = payload.absPath;
    try {
      const st = lstatSync(targetAbs);
      if (st.isSymbolicLink()) {
        unlinkSync(targetAbs);
      } else if (st.isDirectory()) {
        throw new AiloraError('ERR_VALIDATION', `Cannot restore file "${rel}" over a directory`);
      }
    } catch (error) {
      if (error instanceof AiloraError) throw error;
      // Missing target is expected; lstat threw ENOENT.
    }
    atomicWriteBuffer(targetAbs, payload.data);
  }

  const removedFiles: string[] = [];
  for (const file of currentFiles) {
    if (manifestPaths.has(file.rel)) continue;
    const targetAbs = resolve(rootAbs, file.rel);
    if (!isInsideRoot(rootAbs, targetAbs)) continue;
    try {
      const st = lstatSync(targetAbs);
      if (st.isSymbolicLink()) continue;
      if (!st.isFile()) continue;
      unlinkSync(targetAbs);
      removedFiles.push(file.rel);
      pruneEmptyDirs(dirname(targetAbs), rootAbs);
    } catch {
      // A file that vanished concurrently is already in the desired state.
    }
  }

  const restoredFiles = [...manifestByPath.keys()].sort();
  removedFiles.sort();

  try {
    withImmediateTx(params.db, () => {
      appendAuditLog(params.db, {
        actor: 'worker:workspace-snapshot',
        plane: 'orchestrator',
        action: 'workspace.snapshot.restore',
        targetRef: record.id,
        metadata: {
          run_id: params.runId,
          restored_files: restoredFiles.length,
          removed_files: removedFiles.length,
        },
      });
    });
  } catch {
    // Audit logging is best-effort and must not fail an already-completed restore.
  }

  return { restored_files: restoredFiles, removed_files: removedFiles };
}

import { createHash, randomUUID } from 'node:crypto';
import {
  lstatSync,
  mkdirSync,
  realpathSync,
  renameSync,
  rmSync,
  writeFileSync,
  type Stats,
} from 'node:fs';
import { isAbsolute, join, relative, resolve, sep } from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import {
  AiloraError,
  GOAL_WORKSPACE_MAX_COMMIT_BYTES,
  GOAL_WORKSPACE_MAX_FILE_BYTES,
} from '@ailora/protocol';
import { appendAuditLog, appendEventLog, withImmediateTxIfNeeded } from './tx.js';
import {
  assertWorkspaceDiskHeadroom,
  ensureWorkspaceThread,
  goalBlobRelPath,
  goalLifecycleReadOnly,
  readCasBlob,
  validateOwnerId,
  writeCasBlob,
} from './workspace-service.js';
import {
  MANAGED_WORKSPACE_README_PATH,
  getGoalWorkspaceManagedReadme,
  refreshGoalWorkspaceReadme,
} from './goal-readme.js';

export const GOAL_WORKSPACE_MAX_PATH_CHARS = 400;

export interface GoalWorkspaceFileEntry {
  readonly path: string;
  readonly sha256: string;
  readonly bytes: number;
  readonly managed?: boolean | undefined;
}

export interface GoalWorkspaceRevision {
  readonly goal_id: string;
  readonly rev: number;
  readonly parent_rev: number | null;
  readonly manifest_json: string;
  readonly message_md: string | null;
  readonly created_by_run_id: string | null;
  readonly created_at: string;
  readonly files: readonly GoalWorkspaceFileEntry[];
}

export interface GoalWorkspaceSnapshot {
  readonly goal_id: string;
  readonly head_rev: number;
  readonly workspace_thread_id: string | null;
  readonly updated_at: string | null;
  readonly files: readonly GoalWorkspaceFileEntry[];
}

export interface GoalFileChange {
  readonly path: string;
  readonly op?: 'write' | 'delete' | undefined;
  readonly content?: string | Buffer | undefined;
}

export interface GoalWorkspaceDiffEntry {
  readonly path: string;
  readonly change: 'added' | 'removed' | 'modified';
  readonly base_sha256: string | null;
  readonly head_sha256: string | null;
  readonly base_bytes: number | null;
  readonly head_bytes: number | null;
  readonly summary: string;
}

export interface GoalWorkspaceDiff {
  readonly goal_id: string;
  readonly from_rev: number;
  readonly to_rev: number;
  readonly added: number;
  readonly removed: number;
  readonly modified: number;
  readonly non_empty: boolean;
  readonly entries: readonly GoalWorkspaceDiffEntry[];
}

export function validateGoalWorkspacePath(raw: string): string {
  if (typeof raw !== 'string') {
    throw new AiloraError('ERR_VALIDATION', 'Goal workspace path must be a string');
  }
  const path = raw;
  if (path.length < 1 || path.length > GOAL_WORKSPACE_MAX_PATH_CHARS) {
    throw new AiloraError('ERR_VALIDATION', 'Goal workspace path length is out of range');
  }
  if (path.includes('\0'))
    throw new AiloraError('ERR_VALIDATION', 'Goal workspace path contains NUL');
  if (path.includes('\\')) {
    throw new AiloraError('ERR_VALIDATION', 'Goal workspace path must use forward slashes');
  }
  if (path.includes(':')) {
    throw new AiloraError('ERR_VALIDATION', 'Goal workspace path cannot contain a colon');
  }
  if (path.startsWith('/') || path.endsWith('/')) {
    throw new AiloraError(
      'ERR_VALIDATION',
      'Goal workspace path must be a canonical relative path',
    );
  }
  for (const ch of path) {
    const code = ch.charCodeAt(0);
    if (code < 0x20 || code === 0x7f) {
      throw new AiloraError('ERR_VALIDATION', 'Goal workspace path contains control characters');
    }
  }
  const segments = path.split('/');
  if (segments.some((segment) => !segment || segment === '.' || segment === '..')) {
    throw new AiloraError(
      'ERR_VALIDATION',
      'Goal workspace path cannot contain empty, "." or ".." segments',
    );
  }
  return path;
}

function readHead(db: DatabaseSync, goalId: string): number {
  const row = db.prepare('SELECT head_rev FROM goal_workspaces WHERE goal_id = ?').get(goalId) as
    { head_rev: number } | undefined;
  return row?.head_rev ?? 0;
}

function loadRevision(db: DatabaseSync, goalId: string, rev: number): GoalWorkspaceRevision | null {
  if (rev === 0) return null;
  const row = db
    .prepare(
      `SELECT goal_id, rev, parent_rev, manifest_json, message_md, created_by_run_id, created_at
       FROM goal_workspace_revisions WHERE goal_id = ? AND rev = ?`,
    )
    .get(goalId, rev) as
    | {
        goal_id: string;
        rev: number;
        parent_rev: number | null;
        manifest_json: string;
        message_md: string | null;
        created_by_run_id: string | null;
        created_at: string;
      }
    | undefined;
  if (!row) return null;
  const fileRows = db
    .prepare(
      `SELECT path, blob_sha256, bytes FROM goal_files
       WHERE goal_id = ? AND rev = ? ORDER BY path ASC`,
    )
    .all(goalId, rev) as Array<{ path: string; blob_sha256: string; bytes: number }>;
  return {
    ...row,
    files: fileRows.map((f) => ({ path: f.path, sha256: f.blob_sha256, bytes: f.bytes })),
  };
}

function filesMapForRev(
  db: DatabaseSync,
  goalId: string,
  rev: number,
): Map<string, GoalWorkspaceFileEntry> {
  const map = new Map<string, GoalWorkspaceFileEntry>();
  if (rev <= 0) return map;
  const rows = db
    .prepare(
      `SELECT path, blob_sha256, bytes FROM goal_files
       WHERE goal_id = ? AND rev = ? ORDER BY path ASC`,
    )
    .all(goalId, rev) as Array<{ path: string; blob_sha256: string; bytes: number }>;
  for (const row of rows) {
    map.set(row.path, { path: row.path, sha256: row.blob_sha256, bytes: row.bytes });
  }
  return map;
}

function diffFileMaps(
  goalId: string,
  fromRev: number,
  toRev: number,
  from: ReadonlyMap<string, GoalWorkspaceFileEntry>,
  to: ReadonlyMap<string, GoalWorkspaceFileEntry>,
): GoalWorkspaceDiff {
  const paths = [...new Set([...from.keys(), ...to.keys()])].sort();
  const entries: GoalWorkspaceDiffEntry[] = [];
  let added = 0;
  let removed = 0;
  let modified = 0;
  for (const path of paths) {
    const base = from.get(path);
    const head = to.get(path);
    if (!base && head) {
      added += 1;
      entries.push({
        path,
        change: 'added',
        base_sha256: null,
        head_sha256: head.sha256,
        base_bytes: null,
        head_bytes: head.bytes,
        summary: `added ${path} (${head.bytes} B)`,
      });
    } else if (base && !head) {
      removed += 1;
      entries.push({
        path,
        change: 'removed',
        base_sha256: base.sha256,
        head_sha256: null,
        base_bytes: base.bytes,
        head_bytes: null,
        summary: `removed ${path} (${base.bytes} B)`,
      });
    } else if (base && head && (base.sha256 !== head.sha256 || base.bytes !== head.bytes)) {
      modified += 1;
      entries.push({
        path,
        change: 'modified',
        base_sha256: base.sha256,
        head_sha256: head.sha256,
        base_bytes: base.bytes,
        head_bytes: head.bytes,
        summary: `modified ${path} (${base.bytes} B -> ${head.bytes} B)`,
      });
    }
  }
  return {
    goal_id: goalId,
    from_rev: fromRev,
    to_rev: toRev,
    added,
    removed,
    modified,
    non_empty: entries.length > 0,
    entries,
  };
}

export function diffGoalWorkspace(
  db: DatabaseSync,
  goalId: string,
  fromRev: number,
  toRev?: number,
): GoalWorkspaceDiff {
  validateOwnerId(goalId);
  const goal = db.prepare('SELECT id FROM goals WHERE id = ?').get(goalId) as
    { id: string } | undefined;
  if (!goal) throw new AiloraError('ERR_NOT_FOUND', `Goal "${goalId}" not found`);
  const head = readHead(db, goalId);
  const targetRev = toRev ?? head;
  if (!Number.isInteger(fromRev) || fromRev < 0 || !Number.isInteger(targetRev) || targetRev < 0) {
    throw new AiloraError('ERR_VALIDATION', 'Revision numbers must be non-negative integers');
  }
  for (const rev of [fromRev, targetRev]) {
    if (rev > 0 && !loadRevision(db, goalId, rev)) {
      throw new AiloraError('ERR_NOT_FOUND', `Goal revision ${rev} not found`);
    }
  }
  return diffFileMaps(
    goalId,
    fromRev,
    targetRev,
    filesMapForRev(db, goalId, fromRev),
    filesMapForRev(db, goalId, targetRev),
  );
}

/**
 * Lazily initializes the Goal's versioned workspace metadata and hidden workspace thread.
 * Zero-scatter routines never call this function.
 */
export function ensureGoalWorkspace(
  db: DatabaseSync,
  input: { readonly goalId: string; readonly nowIso?: string | undefined },
): GoalWorkspaceSnapshot {
  validateOwnerId(input.goalId);
  const nowIso = input.nowIso ?? new Date().toISOString();
  return withImmediateTxIfNeeded(db, () => {
    const goal = db
      .prepare('SELECT id, workspace_thread_id FROM goals WHERE id = ?')
      .get(input.goalId) as { id: string; workspace_thread_id: string | null } | undefined;
    if (!goal) throw new AiloraError('ERR_NOT_FOUND', `Goal "${input.goalId}" not found`);
    const thread = ensureWorkspaceThread(db, {
      ownerKind: 'goal',
      ownerId: input.goalId,
      nowIso,
    });
    const existing = db
      .prepare('SELECT goal_id FROM goal_workspaces WHERE goal_id = ?')
      .get(input.goalId);
    if (!existing) {
      db.prepare(
        `INSERT INTO goal_workspaces (goal_id, head_rev, updated_at) VALUES (?, 0, ?)`,
      ).run(input.goalId, nowIso);
    }
    refreshGoalWorkspaceReadme(db, input.goalId, nowIso);
    return getGoalWorkspaceSnapshot(db, input.goalId, thread.threadId);
  });
}

export function getGoalWorkspaceSnapshot(
  db: DatabaseSync,
  goalId: string,
  workspaceThreadId?: string | null,
): GoalWorkspaceSnapshot {
  validateOwnerId(goalId);
  const goal = db.prepare('SELECT id, workspace_thread_id FROM goals WHERE id = ?').get(goalId) as
    { id: string; workspace_thread_id: string | null } | undefined;
  if (!goal) throw new AiloraError('ERR_NOT_FOUND', `Goal "${goalId}" not found`);
  const row = db
    .prepare('SELECT head_rev, updated_at FROM goal_workspaces WHERE goal_id = ?')
    .get(goalId) as { head_rev: number; updated_at: string } | undefined;
  const headRev = row?.head_rev ?? 0;
  const files = [...filesMapForRev(db, goalId, headRev).values()];
  const managed = getGoalWorkspaceManagedReadme(db, goalId);
  if (
    managed &&
    managed.rev === headRev &&
    !files.some((file) => file.path === MANAGED_WORKSPACE_README_PATH)
  ) {
    files.push({
      path: managed.path,
      sha256: managed.content_sha256,
      bytes: managed.bytes,
      managed: true,
    });
  }
  return {
    goal_id: goalId,
    head_rev: headRev,
    workspace_thread_id: workspaceThreadId ?? goal.workspace_thread_id ?? null,
    updated_at: row?.updated_at ?? null,
    files,
  };
}

export function listGoalWorkspaceRevisions(
  db: DatabaseSync,
  goalId: string,
): readonly GoalWorkspaceRevision[] {
  validateOwnerId(goalId);
  const rows = db
    .prepare(`SELECT rev FROM goal_workspace_revisions WHERE goal_id = ? ORDER BY rev DESC`)
    .all(goalId) as Array<{ rev: number }>;
  return rows
    .map((row) => loadRevision(db, goalId, row.rev))
    .filter((rev): rev is GoalWorkspaceRevision => rev !== null);
}

export function listGoalWorkspaceFiles(
  db: DatabaseSync,
  goalId: string,
  rev?: number | undefined,
): readonly GoalWorkspaceFileEntry[] {
  validateOwnerId(goalId);
  const head = readHead(db, goalId);
  const targetRev = rev ?? head;
  if (targetRev > 0 && !loadRevision(db, goalId, targetRev)) {
    throw new AiloraError('ERR_NOT_FOUND', `Goal revision ${targetRev} not found`);
  }
  const files = [...filesMapForRev(db, goalId, targetRev).values()];
  const managed = getGoalWorkspaceManagedReadme(db, goalId);
  if (
    managed &&
    managed.rev === targetRev &&
    !files.some((file) => file.path === MANAGED_WORKSPACE_README_PATH)
  ) {
    files.push({
      path: managed.path,
      sha256: managed.content_sha256,
      bytes: managed.bytes,
      managed: true,
    });
  }
  return files;
}

export interface CommitGoalChangesInput {
  readonly goalId: string;
  readonly baseRev: number;
  readonly changes: readonly GoalFileChange[];
  readonly messageMd?: string | null | undefined;
  readonly runId?: string | null | undefined;
  readonly idempotencyKey?: string | undefined;
  readonly actor?: string | undefined;
  readonly nowIso?: string | undefined;
  /** Optional service-level limits (defaults to the shared elastic workspace bounds). */
  readonly maxFileBytes?: number | undefined;
  readonly maxCommitBytes?: number | undefined;
  /** Test/operations override for host disk pressure (defaults to real statfs). */
  readonly diskUsedRatioFn?: (() => number) | undefined;
}

export type CommitGoalChangesResult =
  | {
      readonly ok: true;
      readonly goal_id: string;
      readonly head_rev: number;
      readonly revision: GoalWorkspaceRevision;
      readonly files: readonly GoalWorkspaceFileEntry[];
      readonly idempotent_replay?: boolean | undefined;
    }
  | {
      readonly ok: false;
      readonly code: 'goal_commit_conflict';
      readonly conflict: true;
      readonly goal_id: string;
      readonly base_rev: number;
      readonly head_rev: number;
      readonly diff: GoalWorkspaceDiff;
      readonly attempted_paths: readonly string[];
    };

interface IdempotencyStored {
  readonly rev: number;
}

function idempotencyMetaKey(goalId: string, key: string): string {
  return `goal_ws_idem:${goalId}:${key}`;
}

/**
 * Atomic compare-and-swap commit. Checks head_rev === baseRev inside the transaction; on
 * conflict writes nothing and returns a structured diff between base and current head. Paths
 * are canonical relative paths; blob bytes are content-addressed and verified by SHA-256.
 */
export function commitGoalChanges(
  db: DatabaseSync,
  dataDir: string,
  input: CommitGoalChangesInput,
): CommitGoalChangesResult {
  validateOwnerId(input.goalId);
  if (!Number.isInteger(input.baseRev) || input.baseRev < 0) {
    throw new AiloraError('ERR_VALIDATION', 'base_rev must be a non-negative integer');
  }
  if (!Array.isArray(input.changes) || input.changes.length === 0) {
    throw new AiloraError('ERR_VALIDATION', 'At least one file change is required');
  }
  const normalizedChanges = input.changes.map((change) => {
    const path = validateGoalWorkspacePath(change.path);
    const op = change.op ?? 'write';
    if (op !== 'write' && op !== 'delete') {
      throw new AiloraError('ERR_VALIDATION', 'Goal workspace change op must be write or delete');
    }
    if (op === 'write' && change.content === undefined) {
      throw new AiloraError('ERR_VALIDATION', `Missing content for write of "${path}"`);
    }
    if (op === 'delete') {
      return { path, op, content: change.content, buffer: null as Buffer | null };
    }
    const content = change.content;
    const buffer =
      typeof content === 'string' ? Buffer.from(content, 'utf8') : (content ?? Buffer.alloc(0));
    return { path, op, content, buffer };
  });
  const maxFileBytes = input.maxFileBytes ?? GOAL_WORKSPACE_MAX_FILE_BYTES;
  const maxCommitBytes = input.maxCommitBytes ?? GOAL_WORKSPACE_MAX_COMMIT_BYTES;
  let totalWriteBytes = 0;
  for (const change of normalizedChanges) {
    if (change.op !== 'write' || !change.buffer) continue;
    if (change.buffer.byteLength > maxFileBytes) {
      throw new AiloraError(
        'ERR_VALIDATION',
        `Goal workspace file "${change.path}" exceeds the ${maxFileBytes} byte limit`,
        {
          details: {
            reason: 'goal_workspace_file_too_large',
            path: change.path,
            bytes: change.buffer.byteLength,
            max_file_bytes: maxFileBytes,
          },
        },
      );
    }
    totalWriteBytes += change.buffer.byteLength;
  }
  if (totalWriteBytes > maxCommitBytes) {
    throw new AiloraError(
      'ERR_VALIDATION',
      `Goal workspace commit exceeds the ${maxCommitBytes} byte limit`,
      {
        details: {
          reason: 'goal_workspace_commit_too_large',
          bytes: totalWriteBytes,
          max_commit_bytes: maxCommitBytes,
        },
      },
    );
  }
  const nowIso = input.nowIso ?? new Date().toISOString();
  const idemKey = input.idempotencyKey?.trim() || null;
  assertWorkspaceDiskHeadroom({
    db,
    dataDir,
    nowIso,
    ...(input.diskUsedRatioFn ? { diskUsedRatioFn: input.diskUsedRatioFn } : {}),
  });

  return withImmediateTxIfNeeded(db, (): CommitGoalChangesResult => {
    const goal = db
      .prepare(
        `SELECT g.id, g.status, t.archived_at
         FROM goals g
         LEFT JOIN threads t ON t.id = g.workspace_thread_id AND t.kind = 'workspace'
         WHERE g.id = ?`,
      )
      .get(input.goalId) as { id: string; status: string; archived_at: string | null } | undefined;
    if (!goal) throw new AiloraError('ERR_NOT_FOUND', `Goal "${input.goalId}" not found`);
    if (
      goal.status !== 'active' ||
      goal.archived_at !== null ||
      goalLifecycleReadOnly(db, goal.id)
    ) {
      throw new AiloraError('ERR_CONFLICT', 'Goal workspace is read-only until reopened');
    }
    if (idemKey) {
      const meta = db
        .prepare('SELECT value FROM system_meta WHERE key = ?')
        .get(idempotencyMetaKey(input.goalId, idemKey)) as { value: string } | undefined;
      if (meta) {
        let stored: IdempotencyStored | null = null;
        try {
          const parsed = JSON.parse(meta.value) as IdempotencyStored;
          if (typeof parsed.rev === 'number') stored = parsed;
        } catch {
          stored = null;
        }
        if (stored) {
          const revision = loadRevision(db, input.goalId, stored.rev);
          if (revision) {
            return {
              ok: true,
              goal_id: input.goalId,
              head_rev: readHead(db, input.goalId),
              revision,
              files: revision.files,
              idempotent_replay: true,
            };
          }
        }
      }
    }
    const headRev = readHead(db, input.goalId);
    if (headRev !== input.baseRev) {
      const diff = diffFileMaps(
        input.goalId,
        input.baseRev,
        headRev,
        filesMapForRev(db, input.goalId, input.baseRev),
        filesMapForRev(db, input.goalId, headRev),
      );
      appendAuditLog(db, {
        actor: input.actor ?? 'system:goal-workspace',
        plane: 'db',
        action: 'goal.workspace.conflict',
        targetRef: input.goalId,
        metadata: {
          goal_id: input.goalId,
          base_rev: input.baseRev,
          head_rev: headRev,
          attempted_paths: normalizedChanges.map((c) => c.path),
          diff_entries: diff.entries.length,
        },
        timestamp: nowIso,
      });
      appendEventLog(db, {
        eventType: 'goal.updated',
        entityType: 'goal',
        entityId: input.goalId,
        payload: {
          goal_id: input.goalId,
          goal_workspace_conflict: true,
          base_rev: input.baseRev,
          head_rev: headRev,
          attempted_paths: normalizedChanges.map((c) => c.path),
          diff_entries: diff.entries.length,
        },
        createdAt: nowIso,
      });
      return {
        ok: false,
        code: 'goal_commit_conflict',
        conflict: true,
        goal_id: input.goalId,
        base_rev: input.baseRev,
        head_rev: headRev,
        diff,
        attempted_paths: normalizedChanges.map((c) => c.path),
      };
    }

    ensureWorkspaceThread(db, {
      ownerKind: 'goal',
      ownerId: input.goalId,
      nowIso,
    });
    if (!db.prepare('SELECT 1 FROM goal_workspaces WHERE goal_id = ?').get(input.goalId)) {
      db.prepare(
        'INSERT INTO goal_workspaces (goal_id, head_rev, updated_at) VALUES (?, 0, ?)',
      ).run(input.goalId, nowIso);
    }
    const files = filesMapForRev(db, input.goalId, headRev);
    const written: Array<{
      path: string;
      sha256: string;
      bytes: number;
    }> = [];
    for (const change of normalizedChanges) {
      if (change.op === 'delete') {
        files.delete(change.path);
        continue;
      }
      const buffer = change.buffer ?? Buffer.alloc(0);
      const sha256 = createHash('sha256').update(buffer).digest('hex');
      const rel = goalBlobRelPath(input.goalId, sha256);
      writeCasBlob(dataDir, rel, buffer);
      const entry = { path: change.path, sha256, bytes: buffer.byteLength };
      files.set(change.path, entry);
      written.push(entry);
    }
    const finalFiles = [...files.values()].sort((a, b) => a.path.localeCompare(b.path));
    const manifestJson = JSON.stringify({
      version: 1,
      files: finalFiles.map((file) => ({
        path: file.path,
        sha256: file.sha256,
        bytes: file.bytes,
      })),
    });
    // Rollbacks move head without deleting history, so head_rev + 1 can collide with an
    // already-committed revision. Allocate the next monotonic revision while parent_rev still
    // records the current head (including 0 -> NULL for an empty rollback base).
    const maxRevRow = db
      .prepare(
        'SELECT COALESCE(MAX(rev), 0) AS max_rev FROM goal_workspace_revisions WHERE goal_id = ?',
      )
      .get(input.goalId) as { max_rev: number };
    const newRev = Number(maxRevRow.max_rev) + 1;
    const parentRev = headRev === 0 ? null : headRev;
    db.prepare(
      `INSERT INTO goal_workspace_revisions
         (goal_id, rev, parent_rev, manifest_json, message_md, created_by_run_id, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?)`,
    ).run(
      input.goalId,
      newRev,
      parentRev,
      manifestJson,
      input.messageMd ?? null,
      input.runId ?? null,
      nowIso,
    );
    const insertFile = db.prepare(
      `INSERT INTO goal_files (goal_id, rev, path, blob_sha256, bytes, created_at)
       VALUES (?, ?, ?, ?, ?, ?)`,
    );
    for (const file of finalFiles) {
      insertFile.run(input.goalId, newRev, file.path, file.sha256, file.bytes, nowIso);
    }
    db.prepare('UPDATE goal_workspaces SET head_rev = ?, updated_at = ? WHERE goal_id = ?').run(
      newRev,
      nowIso,
      input.goalId,
    );
    refreshGoalWorkspaceReadme(db, input.goalId, nowIso);
    if (idemKey) {
      db.prepare(
        `INSERT INTO system_meta (key, value, updated_at) VALUES (?, ?, ?)
         ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at`,
      ).run(idempotencyMetaKey(input.goalId, idemKey), JSON.stringify({ rev: newRev }), nowIso);
    }
    appendEventLog(db, {
      eventType: 'goal.updated',
      entityType: 'goal',
      entityId: input.goalId,
      payload: {
        goal_id: input.goalId,
        workspace_rev: newRev,
        parent_rev: parentRev,
        file_count: finalFiles.length,
        ...(input.runId ? { run_id: input.runId } : {}),
      },
      createdAt: nowIso,
    });
    appendAuditLog(db, {
      actor: input.actor ?? 'system:goal-workspace',
      plane: 'db',
      action: 'goal.workspace.committed',
      targetRef: input.goalId,
      metadata: {
        goal_id: input.goalId,
        rev: newRev,
        parent_rev: parentRev,
        run_id: input.runId ?? null,
        changed_paths: normalizedChanges.map((c) => c.path),
        file_count: finalFiles.length,
        written_blobs: written.length,
      },
      timestamp: nowIso,
    });
    const revision = loadRevision(db, input.goalId, newRev);
    if (!revision) throw new AiloraError('ERR_TX_INVARIANT', 'Missing revision after commit');
    return {
      ok: true,
      goal_id: input.goalId,
      head_rev: newRev,
      revision,
      files: revision.files,
    };
  });
}

export function rollbackGoalWorkspace(
  db: DatabaseSync,
  input: {
    readonly goalId: string;
    readonly rev: number;
    readonly actor?: string | undefined;
    readonly nowIso?: string | undefined;
  },
): GoalWorkspaceSnapshot {
  validateOwnerId(input.goalId);
  if (!Number.isInteger(input.rev) || input.rev < 0) {
    throw new AiloraError('ERR_VALIDATION', 'Rollback revision must be a non-negative integer');
  }
  const nowIso = input.nowIso ?? new Date().toISOString();
  return withImmediateTxIfNeeded(db, () => {
    const goal = db
      .prepare(
        `SELECT g.id, g.status, t.archived_at
         FROM goals g
         LEFT JOIN threads t ON t.id = g.workspace_thread_id AND t.kind = 'workspace'
         WHERE g.id = ?`,
      )
      .get(input.goalId) as { id: string; status: string; archived_at: string | null } | undefined;
    if (!goal) throw new AiloraError('ERR_NOT_FOUND', `Goal "${input.goalId}" not found`);
    if (
      goal.status !== 'active' ||
      goal.archived_at !== null ||
      goalLifecycleReadOnly(db, goal.id)
    ) {
      throw new AiloraError('ERR_CONFLICT', 'Goal workspace is read-only until reopened');
    }
    if (input.rev > 0 && !loadRevision(db, input.goalId, input.rev)) {
      throw new AiloraError('ERR_NOT_FOUND', `Goal revision ${input.rev} not found`);
    }
    if (!db.prepare('SELECT 1 FROM goal_workspaces WHERE goal_id = ?').get(input.goalId)) {
      db.prepare(
        'INSERT INTO goal_workspaces (goal_id, head_rev, updated_at) VALUES (?, 0, ?)',
      ).run(input.goalId, nowIso);
    }
    const previousHead = readHead(db, input.goalId);
    db.prepare('UPDATE goal_workspaces SET head_rev = ?, updated_at = ? WHERE goal_id = ?').run(
      input.rev,
      nowIso,
      input.goalId,
    );
    refreshGoalWorkspaceReadme(db, input.goalId, nowIso);
    appendEventLog(db, {
      eventType: 'goal.updated',
      entityType: 'goal',
      entityId: input.goalId,
      payload: {
        goal_id: input.goalId,
        workspace_rolled_back_to_rev: input.rev,
        previous_head_rev: previousHead,
      },
      createdAt: nowIso,
    });
    appendAuditLog(db, {
      actor: input.actor ?? 'system:goal-workspace',
      plane: 'db',
      action: 'goal.workspace.rolled_back',
      targetRef: input.goalId,
      metadata: {
        goal_id: input.goalId,
        from_rev: previousHead,
        to_rev: input.rev,
      },
      timestamp: nowIso,
    });
    return getGoalWorkspaceSnapshot(db, input.goalId);
  });
}

export function readGoalWorkspaceFile(
  db: DatabaseSync,
  dataDir: string,
  input: {
    readonly goalId: string;
    readonly path: string;
    readonly rev?: number | undefined;
  },
): {
  readonly path: string;
  readonly sha256: string;
  readonly bytes: number;
  readonly data: Buffer;
  readonly rev: number;
} {
  validateOwnerId(input.goalId);
  const path = validateGoalWorkspacePath(input.path);
  const head = readHead(db, input.goalId);
  const rev = input.rev ?? head;
  if (rev > 0 && !loadRevision(db, input.goalId, rev)) {
    throw new AiloraError('ERR_NOT_FOUND', `Goal revision ${rev} not found`);
  }
  const row = db
    .prepare('SELECT blob_sha256, bytes FROM goal_files WHERE goal_id = ? AND rev = ? AND path = ?')
    .get(input.goalId, rev, path) as { blob_sha256: string; bytes: number } | undefined;
  if (!row) {
    const managed = getGoalWorkspaceManagedReadme(db, input.goalId);
    if (managed && path === MANAGED_WORKSPACE_README_PATH && managed.rev === rev) {
      const data = Buffer.from(managed.content_md, 'utf8');
      if (
        data.byteLength !== managed.bytes ||
        createHash('sha256').update(data).digest('hex') !== managed.content_sha256
      ) {
        throw new AiloraError('ERR_TX_INVARIANT', 'Managed workspace README failed verification');
      }
      return {
        path,
        sha256: managed.content_sha256,
        bytes: managed.bytes,
        data,
        rev,
      };
    }
    throw new AiloraError('ERR_NOT_FOUND', `Goal file "${path}" not found at rev ${rev}`);
  }
  const data = readCasBlob(
    dataDir,
    goalBlobRelPath(input.goalId, row.blob_sha256),
    row.blob_sha256,
  );
  if (data.byteLength !== row.bytes) {
    throw new AiloraError('ERR_TX_INVARIANT', 'Goal blob size mismatch');
  }
  return { path, sha256: row.blob_sha256, bytes: row.bytes, data, rev };
}

function lstatMaterializedPath(absPath: string): Stats | null {
  try {
    return lstatSync(absPath);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return null;
    throw new AiloraError(
      'ERR_AUTH_FORBIDDEN',
      'Materialized destination path could not be inspected safely',
    );
  }
}

function assertMaterializedRealPathWithinRoot(realRoot: string, absPath: string): void {
  let realPath: string;
  try {
    realPath = realpathSync(absPath);
  } catch {
    throw new AiloraError(
      'ERR_AUTH_FORBIDDEN',
      'Materialized destination path could not be resolved safely',
    );
  }
  if (realPath !== realRoot && !realPath.startsWith(realRoot + sep)) {
    throw new AiloraError('ERR_AUTH_FORBIDDEN', 'Materialized path escapes the run workspace');
  }
}

/**
 * Materializes a read-only snapshot of the Goal workspace into a fresh Run destination.
 * Every ancestor and target segment is checked with lstat/realpath before any directory or
 * file write, so pre-existing symlinks (at destinationRoot, intermediate dirs, or leaf files)
 * fail closed without touching the symlink target.
 */
export function materializeGoalWorkspace(
  db: DatabaseSync,
  dataDir: string,
  input: {
    readonly goalId: string;
    readonly rev: number;
    readonly destinationDir: string;
  },
): {
  readonly goal_id: string;
  readonly rev: number;
  readonly files: readonly GoalWorkspaceFileEntry[];
} {
  validateOwnerId(input.goalId);
  if (!Number.isInteger(input.rev) || input.rev < 0) {
    throw new AiloraError('ERR_VALIDATION', 'Revision must be a non-negative integer');
  }
  if (input.rev > 0 && !loadRevision(db, input.goalId, input.rev)) {
    throw new AiloraError('ERR_NOT_FOUND', `Goal revision ${input.rev} not found`);
  }
  const dataRoot = resolve(dataDir);
  const destinationRoot = resolve(input.destinationDir);
  if (destinationRoot !== dataRoot && !destinationRoot.startsWith(dataRoot + sep)) {
    throw new AiloraError('ERR_AUTH_FORBIDDEN', 'Materialized path escapes the run workspace');
  }
  const rootStat = lstatMaterializedPath(dataRoot);
  if (!rootStat || rootStat.isSymbolicLink() || !rootStat.isDirectory()) {
    throw new AiloraError('ERR_AUTH_FORBIDDEN', 'Materialized data root is not a safe directory');
  }
  const realRoot = realpathSync(dataRoot);
  const relativeDest = relative(dataRoot, destinationRoot);
  if (
    relativeDest.startsWith('..') ||
    isAbsolute(relativeDest) ||
    (relativeDest.length > 0 && !destinationRoot.startsWith(dataRoot + sep))
  ) {
    throw new AiloraError('ERR_AUTH_FORBIDDEN', 'Materialized path escapes the run workspace');
  }

  const ensureSafeSubdirectory = (startAbs: string, segments: readonly string[]): string => {
    let cursor = startAbs;
    for (const segment of segments) {
      cursor = join(cursor, segment);
      let st = lstatMaterializedPath(cursor);
      if (!st) {
        try {
          mkdirSync(cursor);
        } catch (err) {
          if ((err as NodeJS.ErrnoException).code !== 'EEXIST') throw err;
        }
        st = lstatMaterializedPath(cursor);
      }
      if (!st || st.isSymbolicLink() || !st.isDirectory()) {
        throw new AiloraError(
          'ERR_AUTH_FORBIDDEN',
          'Materialized path traverses a symlink or non-directory',
        );
      }
      assertMaterializedRealPathWithinRoot(realRoot, cursor);
    }
    return cursor;
  };

  // Validate and create the destination root chain segment-by-segment before touching files.
  const rootSegments = relativeDest ? relativeDest.split(sep).filter(Boolean) : [];
  ensureSafeSubdirectory(dataRoot, rootSegments);
  assertMaterializedRealPathWithinRoot(realRoot, destinationRoot);
  const files = [...filesMapForRev(db, input.goalId, input.rev).values()];
  for (const file of files) {
    validateGoalWorkspacePath(file.path);
    const pathSegments = file.path.split('/');
    const filename = pathSegments[pathSegments.length - 1]!;
    const parentAbs = ensureSafeSubdirectory(destinationRoot, pathSegments.slice(0, -1));
    const abs = resolve(parentAbs, filename);
    if (abs !== destinationRoot && !abs.startsWith(destinationRoot + sep)) {
      throw new AiloraError('ERR_AUTH_FORBIDDEN', 'Materialized file escapes the run workspace');
    }
    if (!abs.startsWith(parentAbs + sep)) {
      throw new AiloraError('ERR_AUTH_FORBIDDEN', 'Materialized file escapes the run workspace');
    }
    const data = readCasBlob(dataDir, goalBlobRelPath(input.goalId, file.sha256), file.sha256);
    const existing = lstatMaterializedPath(abs);
    if (existing && (existing.isSymbolicLink() || !existing.isFile())) {
      throw new AiloraError('ERR_AUTH_FORBIDDEN', 'Materialized target cannot be a symlink');
    }
    const tmpPath = join(parentAbs, `.${filename}.${randomUUID().slice(0, 8)}.tmp`);
    try {
      writeFileSync(tmpPath, data, { flag: 'wx' });
      const recheck = lstatMaterializedPath(abs);
      if (recheck && (recheck.isSymbolicLink() || !recheck.isFile())) {
        throw new AiloraError('ERR_AUTH_FORBIDDEN', 'Materialized target cannot be a symlink');
      }
      assertMaterializedRealPathWithinRoot(realRoot, parentAbs);
      renameSync(tmpPath, abs);
    } catch (err) {
      try {
        rmSync(tmpPath, { force: true });
      } catch {
        // best-effort temp cleanup
      }
      if (err instanceof AiloraError) throw err;
      throw new AiloraError('ERR_AUTH_FORBIDDEN', 'Materialized file could not be written safely');
    }
  }
  return { goal_id: input.goalId, rev: input.rev, files };
}

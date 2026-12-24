import { createHash, randomUUID } from 'node:crypto';
import {
  existsSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { dirname, join, resolve, sep } from 'node:path';
import { statfsSync } from 'node:fs';
import type { DatabaseSync } from 'node:sqlite';
import { AiloraError, DISK_CRIT_PCT, DISK_WARN_PCT } from '@ailora/protocol';
import {
  appendAuditLog,
  appendEventLog,
  onImmediateTxCommit,
  onImmediateTxRollback,
  withImmediateTxIfNeeded,
} from './tx.js';
import { isInImmediateTx } from './tx.js';

export const APP_KV_DATA_CLASSES = ['user_data', 'telemetry_snapshot', 'cache'] as const;
export type AppKvDataClass = (typeof APP_KV_DATA_CLASSES)[number];

export const WORKSPACE_OWNER_KINDS = ['board', 'goal'] as const;
export type WorkspaceOwnerKind = (typeof WORKSPACE_OWNER_KINDS)[number];

/** Values strictly above 128 KiB are automatically spilled to the workspace CAS. */
export const APP_KV_SPILL_THRESHOLD_BYTES = 128 * 1024;
/** Short-window runaway write fuse (configurable in tests / service options). */
export const APP_KV_BURST_WINDOW_MS = 5 * 60 * 1000;
export const APP_KV_BURST_MAX_BYTES = 128 * 1024 * 1024;

const APP_KV_SPILL_MARKER = '__ailora_app_kv_spill__';
const OWNER_ID_RE = /^[A-Za-z0-9_-]{1,128}$/;
const SHA256_RE = /^[0-9a-f]{64}$/;

export interface AppKvSpillPointer {
  readonly marker: 1;
  readonly sha256: string;
  readonly bytes: number;
}

export interface AppKvRecord {
  readonly owner_kind: WorkspaceOwnerKind;
  readonly owner_id: string;
  readonly key: string;
  readonly value_json: string;
  readonly value?: unknown;
  readonly value_overflow?: boolean;
  readonly overflow_numbers?: readonly string[];
  readonly data_class: AppKvDataClass;
  readonly bytes: number;
  readonly version: number;
  readonly updated_at: string;
  readonly spilled: boolean;
}

export interface AppKvRow {
  readonly owner_kind: WorkspaceOwnerKind;
  readonly owner_id: string;
  readonly key: string;
  readonly value_json: string;
  readonly data_class: AppKvDataClass;
  readonly bytes: number;
  readonly version: number;
  readonly updated_at: string;
}

/**
 * Explicit marker for JSON numeric literals that overflow JS finite numbers (for example the
 * legacy board state `9.0e+999`). Keeping the exact lexeme avoids silently turning the value
 * into `Infinity`/`null` during JSON.parse/JSON.stringify.
 */
export class JsonOverflowNumber {
  constructor(readonly lexeme: string) {}
  toString(): string {
    return this.lexeme;
  }
}

export interface ParsedJsonWithOverflow {
  readonly ok: boolean;
  readonly value?: unknown;
  readonly overflowNumbers: readonly string[];
  readonly error?: string;
}

/**
 * Parses JSON without losing overflowing numeric literals. Overflow tokens are carried as
 * `JsonOverflowNumber` instances so callers can either preserve the raw lexeme or reject it
 * explicitly, never silently turning it into Infinity/null.
 */
export function parseJsonPreservingOverflow(raw: string): ParsedJsonWithOverflow {
  const overflowNumbers: string[] = [];
  let prefix = '__ailora_overflow_json_';
  while (raw.includes(prefix)) prefix = `${prefix}x`;
  const placeholders = new Map<string, string>();
  let transformed = '';
  let i = 0;
  let inString = false;
  while (i < raw.length) {
    const ch = raw[i]!;
    if (inString) {
      transformed += ch;
      if (ch === '\\') {
        const next = raw[i + 1];
        if (next !== undefined) transformed += next;
        i += 2;
        continue;
      }
      if (ch === '"') inString = false;
      i += 1;
      continue;
    }
    if (ch === '"') {
      inString = true;
      transformed += ch;
      i += 1;
      continue;
    }
    if (ch === '-' || (ch >= '0' && ch <= '9')) {
      const match = /^-?(?:0|[1-9]\d*)(?:\.\d+)?(?:[eE][+-]?\d+)?/.exec(raw.slice(i));
      if (match) {
        const token = match[0];
        const numeric = Number(token);
        if (!Number.isFinite(numeric)) {
          const placeholder = `${prefix}${placeholders.size}__`;
          placeholders.set(placeholder, token);
          overflowNumbers.push(token);
          transformed += JSON.stringify(placeholder);
        } else {
          transformed += token;
        }
        i += token.length;
        continue;
      }
    }
    transformed += ch;
    i += 1;
  }
  try {
    const parsed = JSON.parse(transformed) as unknown;
    const restore = (value: unknown): unknown => {
      if (typeof value === 'string') {
        const token = placeholders.get(value);
        return token !== undefined ? new JsonOverflowNumber(token) : value;
      }
      if (Array.isArray(value)) return value.map(restore);
      if (value && typeof value === 'object') {
        const obj = value as Record<string, unknown>;
        const out: Record<string, unknown> = {};
        for (const key of Object.keys(obj)) out[key] = restore(obj[key]);
        return out;
      }
      return value;
    };
    return { ok: true, value: restore(parsed), overflowNumbers };
  } catch (err) {
    return {
      ok: false,
      overflowNumbers,
      error: err instanceof Error ? err.message : 'invalid JSON',
    };
  }
}

/** Serializes JSON preserving any `JsonOverflowNumber` raw numeric lexeme. */
export function stringifyJsonPreservingOverflow(value: unknown): string {
  if (value instanceof JsonOverflowNumber) return value.lexeme;
  if (value === null) return 'null';
  if (typeof value === 'string' || typeof value === 'boolean') return JSON.stringify(value);
  if (typeof value === 'number') {
    if (!Number.isFinite(value)) {
      throw new AiloraError('ERR_VALIDATION', 'Non-finite numbers cannot be serialized');
    }
    return JSON.stringify(value);
  }
  if (Array.isArray(value)) {
    return `[${value.map((item) => stringifyJsonPreservingOverflow(item)).join(',')}]`;
  }
  if (typeof value === 'object') {
    const entries = Object.entries(value as Record<string, unknown>)
      .filter(([, item]) => item !== undefined)
      .map(([key, item]) => `${JSON.stringify(key)}:${stringifyJsonPreservingOverflow(item)}`);
    return `{${entries.join(',')}}`;
  }
  throw new AiloraError('ERR_VALIDATION', `Unsupported JSON value type: ${typeof value}`);
}

export function validateOwnerId(ownerId: string): string {
  if (!OWNER_ID_RE.test(ownerId)) {
    throw new AiloraError('ERR_VALIDATION', 'Invalid workspace owner id');
  }
  return ownerId;
}

export function validateAppKvKey(key: string): string {
  if (typeof key !== 'string' || key.length < 1 || key.length > 128) {
    throw new AiloraError('ERR_VALIDATION', 'app_kv key must be 1..128 characters');
  }
  if (key.includes('\0')) {
    throw new AiloraError('ERR_VALIDATION', 'app_kv key cannot contain NUL');
  }
  return key;
}

export function validateDataClass(raw: unknown): AppKvDataClass {
  if (raw === undefined || raw === null || raw === '') return 'user_data';
  if (raw === 'user_data' || raw === 'telemetry_snapshot' || raw === 'cache') return raw;
  throw new AiloraError('ERR_VALIDATION', 'Invalid app_kv data_class');
}

export function workspaceBlobRelPath(
  ownerKind: WorkspaceOwnerKind,
  ownerId: string,
  sha256: string,
): string {
  if (ownerKind !== 'board' && ownerKind !== 'goal') {
    throw new AiloraError('ERR_VALIDATION', 'Invalid workspace owner kind');
  }
  validateOwnerId(ownerId);
  if (!SHA256_RE.test(sha256)) throw new AiloraError('ERR_VALIDATION', 'Invalid blob sha256');
  return `data/workspaces/${ownerKind}/${ownerId}/blobs/${sha256}`;
}

export function goalBlobRelPath(goalId: string, sha256: string): string {
  validateOwnerId(goalId);
  if (!SHA256_RE.test(sha256)) throw new AiloraError('ERR_VALIDATION', 'Invalid blob sha256');
  return `data/goals/${goalId}/blobs/${sha256}`;
}

function dataRootAbs(dataDir: string): string {
  return resolve(dataDir);
}

function resolveWithinDataRoot(dataDir: string, relPosix: string): string {
  const root = dataRootAbs(dataDir);
  const abs = resolve(root, relPosix.replace(/^\/+/, ''));
  // Every workspace/CAS path is a child of the data root; resolving to the root itself (for
  // example through `data/goals/../..`) must never be accepted as a removable directory.
  if (abs === root || !abs.startsWith(root + sep)) {
    throw new AiloraError('ERR_AUTH_FORBIDDEN', 'Workspace path escapes the data root');
  }
  return abs;
}

function assertNoSymlinkChain(dataDir: string, absPath: string): void {
  const root = dataRootAbs(dataDir);
  const rel = absPath.slice(root.length).replace(/^[\\/]+/, '');
  const segments = rel.split(/[\\/]+/).filter(Boolean);
  let cursor = root;
  for (const segment of segments) {
    cursor = join(cursor, segment);
    if (!existsSync(cursor)) break;
    const st = lstatSync(cursor);
    if (st.isSymbolicLink()) {
      throw new AiloraError('ERR_AUTH_FORBIDDEN', 'Workspace path cannot traverse a symbolic link');
    }
  }
}

/** Atomically writes immutable content-addressed bytes inside the data root. */
export function writeCasBlob(
  dataDir: string,
  relPosix: string,
  bytes: Buffer | string,
): {
  readonly relPosix: string;
  readonly absPath: string;
  readonly sha256: string;
  readonly bytes: number;
} {
  const absPath = resolveWithinDataRoot(dataDir, relPosix);
  assertNoSymlinkChain(dataDir, absPath);
  const buffer = typeof bytes === 'string' ? Buffer.from(bytes, 'utf8') : bytes;
  const sha256 = createHash('sha256').update(buffer).digest('hex');
  mkdirSync(dirname(absPath), { recursive: true });
  assertNoSymlinkChain(dataDir, absPath);
  if (existsSync(absPath)) {
    const existing = readFileSync(absPath);
    const existingSha = createHash('sha256').update(existing).digest('hex');
    if (existingSha === sha256) {
      return { relPosix, absPath, sha256, bytes: buffer.byteLength };
    }
    // Content-addressed path must never collide with different bytes.
    throw new AiloraError('ERR_TX_INVARIANT', 'Content-addressed blob collision');
  }
  const tmp = `${absPath}.${randomUUID().slice(0, 8)}.tmp`;
  writeFileSync(tmp, buffer, { flag: 'wx' });
  try {
    renameSync(tmp, absPath);
  } catch (err) {
    try {
      rmSync(tmp, { force: true });
    } catch {
      // ignore cleanup failure
    }
    throw err;
  }
  return { relPosix, absPath, sha256, bytes: buffer.byteLength };
}

export function readCasBlob(dataDir: string, relPosix: string, expectedSha256?: string): Buffer {
  const absPath = resolveWithinDataRoot(dataDir, relPosix);
  if (!existsSync(absPath)) {
    throw new AiloraError('ERR_NOT_FOUND', 'Workspace blob not found');
  }
  assertNoSymlinkChain(dataDir, absPath);
  const st = lstatSync(absPath);
  if (!st.isFile() || st.isSymbolicLink()) {
    throw new AiloraError('ERR_VALIDATION', 'Workspace blob is not a regular file');
  }
  const bytes = readFileSync(absPath);
  if (expectedSha256) {
    const actual = createHash('sha256').update(bytes).digest('hex');
    if (actual !== expectedSha256) {
      throw new AiloraError('ERR_TX_INVARIANT', 'Workspace blob SHA-256 verification failed');
    }
  }
  return bytes;
}

export function parseAppKvSpillPointerShape(raw: string): AppKvSpillPointer | null {
  try {
    const parsed = JSON.parse(raw) as unknown;
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return null;
    const obj = parsed as Record<string, unknown>;
    const keys = Object.keys(obj);
    if (
      keys.length !== 3 ||
      obj[APP_KV_SPILL_MARKER] !== 1 ||
      typeof obj['sha256'] !== 'string' ||
      !SHA256_RE.test(obj['sha256']) ||
      typeof obj['bytes'] !== 'number' ||
      !Number.isInteger(obj['bytes']) ||
      obj['bytes'] < 0
    ) {
      return null;
    }
    return { marker: 1, sha256: obj['sha256'], bytes: obj['bytes'] };
  } catch {
    return null;
  }
}

export function makeAppKvSpillPointer(sha256: string, bytes: number): string {
  return JSON.stringify({ [APP_KV_SPILL_MARKER]: 1, sha256, bytes });
}

/**
 * Canonical spill pointer recognition: only values above the spill threshold in canonical
 * marker/sha256/bytes JSON shape are treated as pointers. Small JSON values that merely happen
 * to share the shape stay literal inline data, and malformed pointers cannot hide behind a
 * coincidental object shape.
 */
export function parseAppKvSpillPointer(raw: string): AppKvSpillPointer | null {
  const pointer = parseAppKvSpillPointerShape(raw);
  if (!pointer) return null;
  if (pointer.bytes <= APP_KV_SPILL_THRESHOLD_BYTES) return null;
  if (raw !== makeAppKvSpillPointer(pointer.sha256, pointer.bytes)) return null;
  return pointer;
}

function rowToAppKvRow(row: Record<string, unknown>): AppKvRow {
  return {
    owner_kind: String(row['owner_kind']) as WorkspaceOwnerKind,
    owner_id: String(row['owner_id']),
    key: String(row['key']),
    value_json: String(row['value_json']),
    data_class: String(row['data_class']) as AppKvDataClass,
    bytes: Number(row['bytes']),
    version: Number(row['version']),
    updated_at: String(row['updated_at']),
  };
}

function hydrateAppKvRecord(dataDir: string, row: AppKvRow): AppKvRecord {
  let rawValueJson = row.value_json;
  let spilled = false;
  let logicalBytes = row.bytes;
  const pointerShape = parseAppKvSpillPointerShape(row.value_json);
  if (pointerShape && pointerShape.bytes > APP_KV_SPILL_THRESHOLD_BYTES) {
    const pointer = parseAppKvSpillPointer(row.value_json);
    if (!pointer) {
      throw new AiloraError('ERR_TX_INVARIANT', 'app_kv spill pointer is not canonical JSON');
    }
    if (row.bytes !== pointer.bytes) {
      throw new AiloraError('ERR_TX_INVARIANT', 'app_kv spill row byte count mismatch');
    }
    spilled = true;
    const rel = workspaceBlobRelPath(row.owner_kind, row.owner_id, pointer.sha256);
    const blob = readCasBlob(dataDir, rel, pointer.sha256);
    if (blob.byteLength !== pointer.bytes) {
      throw new AiloraError('ERR_TX_INVARIANT', 'app_kv spill blob size mismatch');
    }
    rawValueJson = blob.toString('utf8');
    logicalBytes = pointer.bytes;
  }
  const parsed = parseJsonPreservingOverflow(rawValueJson);
  if (!parsed.ok) {
    throw new AiloraError('ERR_TX_INVARIANT', 'app_kv row contains invalid JSON value');
  }
  return {
    owner_kind: row.owner_kind,
    owner_id: row.owner_id,
    key: row.key,
    value_json: rawValueJson,
    ...(parsed.overflowNumbers.length === 0
      ? { value: parsed.value }
      : { value_overflow: true, overflow_numbers: parsed.overflowNumbers }),
    data_class: row.data_class,
    bytes: logicalBytes,
    version: row.version,
    updated_at: row.updated_at,
    spilled,
  };
}

export function getAppKv(
  db: DatabaseSync,
  dataDir: string,
  ownerKind: WorkspaceOwnerKind,
  ownerId: string,
  key: string,
): AppKvRecord | null {
  validateOwnerId(ownerId);
  validateAppKvKey(key);
  const row = db
    .prepare('SELECT * FROM app_kv WHERE owner_kind = ? AND owner_id = ? AND key = ? LIMIT 1')
    .get(ownerKind, ownerId, key) as Record<string, unknown> | undefined;
  if (!row) return null;
  return hydrateAppKvRecord(dataDir, rowToAppKvRow(row));
}

export function listAppKv(
  db: DatabaseSync,
  dataDir: string,
  ownerKind: WorkspaceOwnerKind,
  ownerId: string,
  options: {
    readonly dataClass?: AppKvDataClass | undefined;
    readonly limit?: number | undefined;
  } = {},
): AppKvRecord[] {
  validateOwnerId(ownerId);
  const limit = Math.min(5000, Math.max(1, options.limit ?? 2000));
  const rows = (
    options.dataClass
      ? db
          .prepare(
            `SELECT * FROM app_kv WHERE owner_kind = ? AND owner_id = ? AND data_class = ?
             ORDER BY key ASC LIMIT ?`,
          )
          .all(ownerKind, ownerId, options.dataClass, limit)
      : db
          .prepare(
            'SELECT * FROM app_kv WHERE owner_kind = ? AND owner_id = ? ORDER BY key ASC LIMIT ?',
          )
          .all(ownerKind, ownerId, limit)
  ) as Array<Record<string, unknown>>;
  return rows.map((row) => hydrateAppKvRecord(dataDir, rowToAppKvRow(row)));
}

export interface PutAppKvInput {
  readonly ownerKind: WorkspaceOwnerKind;
  readonly ownerId: string;
  readonly key: string;
  readonly value?: unknown;
  readonly valueJson?: string;
  readonly dataClass?: AppKvDataClass | undefined;
  readonly expectedVersion?: number | undefined;
  readonly updatedAt?: string | undefined;
  readonly nowMs?: number | undefined;
  readonly burstMaxBytes?: number | undefined;
  readonly burstWindowMs?: number | undefined;
  readonly diskUsedRatioFn?: (() => number) | undefined;
  readonly skipOwnerWritableCheck?: boolean | undefined;
}

export type PutAppKvResult =
  | { readonly ok: true; readonly record: AppKvRecord; readonly created: boolean }
  | {
      readonly ok: false;
      readonly conflict: true;
      readonly error: 'app_kv_conflict';
      readonly current: {
        readonly version: number;
        readonly updated_at: string;
        readonly data_class: AppKvDataClass;
        readonly bytes: number;
      } | null;
    };

interface BurstState {
  windowStartMs: number;
  bytes: number;
  fusedUntilMs: number;
}
const burstStates = new WeakMap<DatabaseSync, BurstState>();

function defaultDiskUsedRatio(dataDir: string): number {
  try {
    const st = statfsSync(dataDir);
    if (!st || !Number.isFinite(st.blocks) || st.blocks <= 0) return 0;
    const used = st.blocks - st.bavail;
    if (!Number.isFinite(used)) return 0;
    return Math.min(1, Math.max(0, used / st.blocks));
  } catch {
    return 0;
  }
}

function writeMainNoticeOnce(
  db: DatabaseSync,
  noticeKind: 'disk_crit' | 'burst_fuse' | 'disk_warn',
  text: string,
  nowIso: string,
): boolean {
  const metaKey = `workspace.notice.${noticeKind}_v1`;
  const exists = db.prepare('SELECT value FROM system_meta WHERE key = ?').get(metaKey);
  if (exists) return false;
  const mainThread = db.prepare("SELECT id FROM threads WHERE id = 'thread_main'").get() as
    { id: string } | undefined;
  if (mainThread) {
    const msgId = `msg_${randomUUID()}`;
    db.prepare(
      `INSERT INTO messages (id, thread_id, role, content_json, client_mutation_id, run_id, unread, created_at)
       VALUES (?, 'thread_main', 'ailora', ?, NULL, NULL, 1, ?)`,
    ).run(msgId, JSON.stringify({ text }), nowIso);
    try {
      db.prepare(
        'INSERT INTO messages_fts (message_id, thread_id, body_text) VALUES (?, ?, ?)',
      ).run(msgId, 'thread_main', text);
    } catch {
      // FTS is best-effort.
    }
    try {
      appendEventLog(db, {
        eventType: 'message.created',
        entityType: 'message',
        entityId: msgId,
        payload: { message_id: msgId, thread_id: 'thread_main', role: 'ailora', run_id: null },
        createdAt: nowIso,
      });
    } catch {
      // EventLog is best-effort.
    }
  }
  db.prepare(
    `INSERT INTO system_meta (key, value, updated_at) VALUES (?, ?, ?)
     ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at`,
  ).run(metaKey, JSON.stringify({ notified_at: nowIso, notice: noticeKind }), nowIso);
  try {
    appendAuditLog(db, {
      actor: 'system:workspace-guard',
      plane: 'db',
      action: `workspace.notice.${noticeKind}`,
      targetRef: 'thread_main',
      metadata: { notice: noticeKind },
      timestamp: nowIso,
    });
  } catch {
    // Audit is best-effort if the table is absent in a minimal harness.
  }
  return true;
}

function notifyMainOnce(
  db: DatabaseSync,
  noticeKind: 'disk_crit' | 'burst_fuse' | 'disk_warn',
  text: string,
  nowIso: string,
): boolean {
  const metaKey = `workspace.notice.${noticeKind}_v1`;
  const exists = db.prepare('SELECT value FROM system_meta WHERE key = ?').get(metaKey);
  if (exists) return false;
  if (isInImmediateTx(db)) {
    // Guard failures abort the enclosing transaction; persist the one-time notice in its own
    // transaction once the outer tx settles so rollback cannot discard the user-facing message.
    const persistNotice = () => {
      withImmediateTxIfNeeded(db, () => {
        writeMainNoticeOnce(db, noticeKind, text, nowIso);
      });
    };
    onImmediateTxCommit(db, persistNotice);
    onImmediateTxRollback(db, persistNotice);
    return true;
  }
  return writeMainNoticeOnce(db, noticeKind, text, nowIso);
}

/**
 * Shared elastic disk-waterline preflight for workspace writes (app_kv and Goal CAS commits).
 * Disk >=90% pauses automatic writes and notifies the main thread once; >=80% warns once.
 */
export function assertWorkspaceDiskHeadroom(input: {
  readonly db: DatabaseSync;
  readonly dataDir: string;
  readonly nowIso: string;
  readonly diskUsedRatioFn?: (() => number) | undefined;
}): number {
  const ratio = input.diskUsedRatioFn
    ? input.diskUsedRatioFn()
    : defaultDiskUsedRatio(input.dataDir);
  if (ratio * 100 >= DISK_CRIT_PCT) {
    notifyMainOnce(
      input.db,
      'disk_crit',
      '存储空间已接近上限，已暂停应用自动写入以保护现有文件；请清理旧文件或释放磁盘空间。',
      input.nowIso,
    );
    throw new AiloraError(
      'ERR_CONFLICT',
      `Workspace automatic writes are paused because disk usage is ${(ratio * 100).toFixed(1)}% (>= ${DISK_CRIT_PCT}%)`,
      { details: { reason: 'disk_crit', disk_used_pct: Math.round(ratio * 10000) / 100 } },
    );
  }
  if (ratio * 100 >= DISK_WARN_PCT) {
    notifyMainOnce(
      input.db,
      'disk_warn',
      '存储空间已超过预警水位，建议清理旧文件或归档不再需要的应用数据。',
      input.nowIso,
    );
  }
  return ratio;
}

/**
 * True when the Goal itself or any ancestor is no longer active (done/archived), so lifecycle
 * closure applies to the whole descendant subtree even if a child's own status row still says
 * `active` and its workspace thread was never lazily materialized/archived yet.
 */
export function goalLifecycleReadOnly(db: DatabaseSync, goalId: string): boolean {
  const row = db
    .prepare(
      `WITH RECURSIVE lineage(id, parent_id, status) AS (
         SELECT id, parent_id, status FROM goals WHERE id = ?
         UNION
         SELECT g.id, g.parent_id, g.status
         FROM goals g
         JOIN lineage l ON g.id = l.parent_id
       )
       SELECT 1 AS paused FROM lineage WHERE status <> 'active' LIMIT 1`,
    )
    .get(goalId);
  return Boolean(row);
}

function ownerWritable(db: DatabaseSync, ownerKind: WorkspaceOwnerKind, ownerId: string): void {
  if (ownerKind === 'goal') {
    const goal = db
      .prepare(
        `SELECT g.status, t.archived_at
         FROM goals g
         LEFT JOIN threads t ON t.id = g.workspace_thread_id AND t.kind = 'workspace'
         WHERE g.id = ?`,
      )
      .get(ownerId) as { status: string; archived_at: string | null } | undefined;
    if (!goal) throw new AiloraError('ERR_NOT_FOUND', `Goal "${ownerId}" not found`);
    if (
      goal.status !== 'active' ||
      goal.archived_at !== null ||
      goalLifecycleReadOnly(db, ownerId)
    ) {
      throw new AiloraError('ERR_CONFLICT', 'Goal workspace is read-only until reopened');
    }
  } else {
    const board = db.prepare('SELECT deleted_at FROM boards WHERE id = ?').get(ownerId) as
      { deleted_at: string | null } | undefined;
    if (!board) throw new AiloraError('ERR_NOT_FOUND', `Board "${ownerId}" not found`);
    if (board.deleted_at !== null) {
      throw new AiloraError('ERR_CONFLICT', 'Board is in Trash; restore it before writing data');
    }
  }
}

/**
 * Writes one app_kv entry with owner isolation, strict optimistic version check, automatic
 * >128 KiB content-addressed spill, and elastic waterline guards (disk 90% red + abnormal burst
 * fuse with one-time main-thread notice). `user_data` is never deleted here.
 */
export function putAppKv(db: DatabaseSync, dataDir: string, input: PutAppKvInput): PutAppKvResult {
  validateOwnerId(input.ownerId);
  const key = validateAppKvKey(input.key);
  const dataClass = validateDataClass(input.dataClass);
  const nowMs = input.nowMs ?? Date.now();
  const nowIso = input.updatedAt ?? new Date(nowMs).toISOString();

  let valueJson: string;
  if (input.valueJson !== undefined) {
    const parsed = parseJsonPreservingOverflow(input.valueJson);
    if (!parsed.ok) {
      throw new AiloraError('ERR_VALIDATION', 'Invalid JSON value for app_kv');
    }
    valueJson = input.valueJson;
  } else {
    try {
      const serialized = stringifyJsonPreservingOverflow(input.value ?? null);
      valueJson = serialized;
    } catch (err) {
      if (err instanceof AiloraError) throw err;
      throw new AiloraError('ERR_VALIDATION', 'Value is not JSON-serializable');
    }
  }
  const logicalBytes = Buffer.byteLength(valueJson, 'utf8');
  assertWorkspaceDiskHeadroom({
    db,
    dataDir,
    nowIso,
    ...(input.diskUsedRatioFn ? { diskUsedRatioFn: input.diskUsedRatioFn } : {}),
  });

  const windowMs = input.burstWindowMs ?? APP_KV_BURST_WINDOW_MS;
  const burstMax = input.burstMaxBytes ?? APP_KV_BURST_MAX_BYTES;
  let burst = burstStates.get(db);
  if (!burst) {
    burst = { windowStartMs: nowMs, bytes: 0, fusedUntilMs: 0 };
    burstStates.set(db, burst);
  }
  if (nowMs - burst.windowStartMs > windowMs) {
    burst.windowStartMs = nowMs;
    burst.bytes = 0;
    burst.fusedUntilMs = 0;
  }
  if (burst.fusedUntilMs > nowMs) {
    notifyMainOnce(
      db,
      'burst_fuse',
      '检测到应用数据在短时间内异常增长，已暂停自动写入以防失控；请确认来源并清理后再继续。',
      nowIso,
    );
    throw new AiloraError(
      'ERR_CONFLICT',
      'Workspace writes are temporarily paused by the abnormal burst fuse',
      { details: { reason: 'burst_fuse', fuse_until: new Date(burst.fusedUntilMs).toISOString() } },
    );
  }
  if (burst.bytes + logicalBytes > burstMax) {
    burst.fusedUntilMs = nowMs + windowMs;
    notifyMainOnce(
      db,
      'burst_fuse',
      '检测到应用数据在短时间内异常增长，已暂停自动写入以防失控；请确认来源并清理后再继续。',
      nowIso,
    );
    throw new AiloraError('ERR_CONFLICT', 'Workspace abnormal write burst fuse triggered', {
      details: { reason: 'burst_fuse', window_bytes: burst.bytes + logicalBytes, limit: burstMax },
    });
  }
  // Count every validated attempt before touching the spill CAS, so rejected/conflicting writes
  // cannot bypass the short-window disk-runaway fuse.
  burst.bytes += logicalBytes;

  if (!input.skipOwnerWritableCheck) ownerWritable(db, input.ownerKind, input.ownerId);

  const sha256 = createHash('sha256').update(valueJson, 'utf8').digest('hex');
  const spilled = logicalBytes > APP_KV_SPILL_THRESHOLD_BYTES;
  const storedValueJson = spilled ? makeAppKvSpillPointer(sha256, logicalBytes) : valueJson;
  let newBlobRel: string | null = null;
  const cleanupNewBlob = (): void => {
    const rel = newBlobRel;
    newBlobRel = null;
    if (!rel) return;
    try {
      const abs = resolveWithinDataRoot(dataDir, rel);
      if (existsSync(abs)) rmSync(abs, { force: true });
    } catch {
      // Housekeeping GC is the safety net.
    }
  };
  if (spilled) {
    const rel = workspaceBlobRelPath(input.ownerKind, input.ownerId, sha256);
    const abs = resolveWithinDataRoot(dataDir, rel);
    const existedBefore = existsSync(abs);
    try {
      // Always go through writeCasBlob so an existing file at the CAS path is hash/symlink
      // verified rather than silently trusted by a bare existsSync check.
      writeCasBlob(dataDir, rel, Buffer.from(valueJson, 'utf8'));
    } catch (err) {
      if (err instanceof AiloraError) throw err;
      throw new AiloraError('ERR_INTERNAL', 'Failed to spill app_kv value to workspace CAS');
    }
    if (!existedBefore) newBlobRel = rel;
  }

  let result: PutAppKvResult;
  try {
    result = withImmediateTxIfNeeded(db, (): PutAppKvResult => {
      if (!input.skipOwnerWritableCheck) ownerWritable(db, input.ownerKind, input.ownerId);
      const existing = db
        .prepare(
          'SELECT version, updated_at, data_class, bytes FROM app_kv WHERE owner_kind = ? AND owner_id = ? AND key = ?',
        )
        .get(input.ownerKind, input.ownerId, key) as
        | { version: number; updated_at: string; data_class: AppKvDataClass; bytes: number }
        | undefined;
      if (input.expectedVersion !== undefined) {
        const expected = input.expectedVersion;
        if (!existing && expected !== 0) {
          return {
            ok: false,
            conflict: true,
            error: 'app_kv_conflict',
            current: null,
          };
        }
        if (existing && existing.version !== expected) {
          return {
            ok: false,
            conflict: true,
            error: 'app_kv_conflict',
            current: {
              version: existing.version,
              updated_at: existing.updated_at,
              data_class: existing.data_class,
              bytes: existing.bytes,
            },
          };
        }
      }
      if (existing) {
        db.prepare(
          `UPDATE app_kv SET value_json = ?, data_class = ?, bytes = ?, version = version + 1, updated_at = ?
           WHERE owner_kind = ? AND owner_id = ? AND key = ?`,
        ).run(
          storedValueJson,
          dataClass,
          logicalBytes,
          nowIso,
          input.ownerKind,
          input.ownerId,
          key,
        );
      } else {
        db.prepare(
          `INSERT INTO app_kv (owner_kind, owner_id, key, value_json, data_class, bytes, version, updated_at)
           VALUES (?, ?, ?, ?, ?, ?, 1, ?)`,
        ).run(
          input.ownerKind,
          input.ownerId,
          key,
          storedValueJson,
          dataClass,
          logicalBytes,
          nowIso,
        );
      }
      if (newBlobRel && isInImmediateTx(db)) {
        // If this write is nested inside an enclosing transaction that later rolls back, remove
        // the blob we created here so the CAS never leaks unreferenced files.
        onImmediateTxRollback(db, cleanupNewBlob);
      }
      appendEventLog(db, {
        eventType: input.ownerKind === 'board' ? 'board.updated' : 'goal.updated',
        entityType: input.ownerKind,
        entityId: input.ownerId,
        payload: {
          [input.ownerKind === 'board' ? 'board_id' : 'goal_id']: input.ownerId,
          app_kv_key: key,
          data_class: dataClass,
          version: existing ? existing.version + 1 : 1,
          spilled,
        },
        createdAt: nowIso,
      });
      const record = getAppKv(db, dataDir, input.ownerKind, input.ownerId, key);
      if (!record) throw new AiloraError('ERR_TX_INVARIANT', 'app_kv row missing after write');
      return { ok: true, record, created: !existing };
    });
  } catch (err) {
    cleanupNewBlob();
    throw err;
  }
  if (!result.ok) cleanupNewBlob();
  return result;
}

export function deleteAppKv(
  db: DatabaseSync,
  input: {
    readonly ownerKind: WorkspaceOwnerKind;
    readonly ownerId: string;
    readonly key: string;
    readonly expectedVersion?: number | undefined;
    readonly nowIso?: string | undefined;
    readonly skipOwnerWritableCheck?: boolean | undefined;
  },
): { readonly ok: boolean; readonly deleted: boolean; readonly conflict?: boolean } {
  validateOwnerId(input.ownerId);
  const key = validateAppKvKey(input.key);
  const nowIso = input.nowIso ?? new Date().toISOString();
  return withImmediateTxIfNeeded(db, () => {
    if (!input.skipOwnerWritableCheck) ownerWritable(db, input.ownerKind, input.ownerId);
    const existing = db
      .prepare('SELECT version FROM app_kv WHERE owner_kind = ? AND owner_id = ? AND key = ?')
      .get(input.ownerKind, input.ownerId, key) as { version: number } | undefined;
    if (!existing) return { ok: true, deleted: false };
    if (input.expectedVersion !== undefined && existing.version !== input.expectedVersion) {
      return { ok: false, deleted: false, conflict: true };
    }
    db.prepare('DELETE FROM app_kv WHERE owner_kind = ? AND owner_id = ? AND key = ?').run(
      input.ownerKind,
      input.ownerId,
      key,
    );
    appendEventLog(db, {
      eventType: input.ownerKind === 'board' ? 'board.updated' : 'goal.updated',
      entityType: input.ownerKind,
      entityId: input.ownerId,
      payload: {
        [input.ownerKind === 'board' ? 'board_id' : 'goal_id']: input.ownerId,
        app_kv_key_deleted: key,
      },
      createdAt: nowIso,
    });
    return { ok: true, deleted: true };
  });
}

/** Replaces/merges an owner's app_kv from a plain state object (legacy board API view). */
export function replaceAppKvState(
  db: DatabaseSync,
  dataDir: string,
  input: {
    readonly ownerKind: WorkspaceOwnerKind;
    readonly ownerId: string;
    readonly state: Record<string, unknown>;
    readonly replace: boolean;
    readonly deleteKeys?: readonly string[] | undefined;
    readonly nowIso?: string | undefined;
    readonly nowMs?: number | undefined;
  },
): void {
  const nowMs = input.nowMs ?? Date.now();
  const nowIso = input.nowIso ?? new Date(nowMs).toISOString();
  const entries = Object.entries(input.state).filter(([, value]) => value !== undefined);
  // Validate every key before the transaction writes any spill blob, so a malformed later key
  // cannot leave earlier large-value CAS files behind.
  for (const [key] of entries) validateAppKvKey(key);
  for (const key of input.deleteKeys ?? []) validateAppKvKey(key);
  withImmediateTxIfNeeded(db, () => {
    if (input.replace) {
      db.prepare(
        "DELETE FROM app_kv WHERE owner_kind = ? AND owner_id = ? AND data_class = 'user_data'",
      ).run(input.ownerKind, input.ownerId);
    }
    for (const [key, value] of entries) {
      const res = putAppKv(db, dataDir, {
        ownerKind: input.ownerKind,
        ownerId: input.ownerId,
        key,
        value,
        dataClass: 'user_data',
        skipOwnerWritableCheck: true,
        nowMs,
        updatedAt: nowIso,
      });
      if (!res.ok) {
        throw new AiloraError('ERR_TX_INVARIANT', 'Unconditional app_kv write conflicted');
      }
    }
    for (const key of input.deleteKeys ?? []) {
      deleteAppKv(db, {
        ownerKind: input.ownerKind,
        ownerId: input.ownerId,
        key,
        nowIso,
        skipOwnerWritableCheck: true,
      });
    }
  });
}

export function hydrateBoardConfigJson(
  db: DatabaseSync,
  dataDir: string,
  board: { readonly id: string; readonly config_json: string },
): string {
  let cfg: Record<string, unknown> = {};
  const parsedConfig = parseJsonPreservingOverflow(board.config_json);
  if (
    parsedConfig.ok &&
    parsedConfig.value &&
    typeof parsedConfig.value === 'object' &&
    !Array.isArray(parsedConfig.value)
  ) {
    cfg = parsedConfig.value as Record<string, unknown>;
  }
  // Legacy frozen archive must not leak into live responses once app_kv owns the state.
  delete cfg['state'];
  const rows = db
    .prepare(
      `SELECT * FROM app_kv
       WHERE owner_kind = 'board' AND owner_id = ? AND data_class = 'user_data'
       ORDER BY key ASC`,
    )
    .all(board.id) as Array<Record<string, unknown>>;
  const hydratedRows = rows.map((row) => hydrateAppKvRecord(dataDir, rowToAppKvRow(row)));
  const state: Record<string, unknown> = {};
  for (const row of hydratedRows) {
    if (row.value_overflow) {
      // Preserve overflowing numeric lexemes as JSON numbers in config_json.state (matching
      // the app_kv value_json/overflow_numbers contract) instead of quoting them as strings.
      const parsedValue = parseJsonPreservingOverflow(row.value_json);
      if (!parsedValue.ok) {
        throw new AiloraError('ERR_TX_INVARIANT', 'app_kv row contains invalid JSON value');
      }
      state[row.key] = parsedValue.value;
    } else {
      state[row.key] = row.value;
    }
  }
  cfg['state'] = state;
  return stringifyJsonPreservingOverflow(cfg);
}

export function serializeBoardWithAppKv<
  T extends { readonly id: string; readonly config_json: string },
>(db: DatabaseSync, dataDir: string, row: T): T & { readonly config_json: string } {
  return { ...row, config_json: hydrateBoardConfigJson(db, dataDir, row) };
}

export function ensureWorkspaceThread(
  db: DatabaseSync,
  input: {
    readonly ownerKind: WorkspaceOwnerKind;
    readonly ownerId: string;
    readonly nowIso?: string | undefined;
  },
): { readonly threadId: string; readonly created: boolean } {
  validateOwnerId(input.ownerId);
  const nowIso = input.nowIso ?? new Date().toISOString();
  return withImmediateTxIfNeeded(db, () => {
    if (input.ownerKind === 'goal') {
      const goal = db
        .prepare('SELECT id, title, status, workspace_thread_id FROM goals WHERE id = ?')
        .get(input.ownerId) as
        | { id: string; title: string; status: string; workspace_thread_id: string | null }
        | undefined;
      if (!goal) throw new AiloraError('ERR_NOT_FOUND', `Goal "${input.ownerId}" not found`);
      if (goal.workspace_thread_id) {
        const existing = db
          .prepare("SELECT id, archived_at FROM threads WHERE id = ? AND kind = 'workspace'")
          .get(goal.workspace_thread_id) as { id: string; archived_at: string | null } | undefined;
        if (!existing) {
          throw new AiloraError('ERR_TX_INVARIANT', 'Goal workspace thread binding is broken');
        }
        if (goalLifecycleReadOnly(db, goal.id) && existing.archived_at === null) {
          setWorkspaceThreadArchived(db, {
            workspaceThreadId: existing.id,
            archived: true,
            nowIso,
          });
        }
        return { threadId: existing.id, created: false };
      }
      const threadId = `thr_ws_${randomUUID()}`;
      db.prepare(
        `INSERT INTO threads (id, kind, title, parent_thread_id, parent_message_id, pinned, archived_at, created_at, updated_at)
         VALUES (?, 'workspace', ?, NULL, NULL, 0, ?, ?, ?)`,
      ).run(
        threadId,
        `关注 · ${goal.title}`.slice(0, 120),
        goalLifecycleReadOnly(db, goal.id) ? nowIso : null,
        nowIso,
        nowIso,
      );
      db.prepare(
        'UPDATE goals SET workspace_thread_id = ?, updated_at = ? WHERE id = ? AND workspace_thread_id IS NULL',
      ).run(threadId, nowIso, input.ownerId);
      appendEventLog(db, {
        eventType: 'goal.updated',
        entityType: 'goal',
        entityId: input.ownerId,
        payload: { goal_id: input.ownerId, workspace_thread_id: threadId },
        createdAt: nowIso,
      });
      return { threadId, created: true };
    }
    const board = db
      .prepare('SELECT id, title, workspace_thread_id, deleted_at FROM boards WHERE id = ?')
      .get(input.ownerId) as
      | { id: string; title: string; workspace_thread_id: string | null; deleted_at: string | null }
      | undefined;
    if (!board) throw new AiloraError('ERR_NOT_FOUND', `Board "${input.ownerId}" not found`);
    if (board.workspace_thread_id) {
      const existing = db
        .prepare("SELECT id FROM threads WHERE id = ? AND kind = 'workspace'")
        .get(board.workspace_thread_id) as { id: string } | undefined;
      if (!existing) {
        throw new AiloraError('ERR_TX_INVARIANT', 'Board workspace thread binding is broken');
      }
      return { threadId: existing.id, created: false };
    }
    const threadId = `thr_ws_${randomUUID()}`;
    db.prepare(
      `INSERT INTO threads (id, kind, title, parent_thread_id, parent_message_id, pinned, created_at, updated_at)
       VALUES (?, 'workspace', ?, NULL, NULL, 0, ?, ?)`,
    ).run(threadId, `应用 · ${board.title}`.slice(0, 120), nowIso, nowIso);
    db.prepare(
      'UPDATE boards SET workspace_thread_id = ?, updated_at = ? WHERE id = ? AND workspace_thread_id IS NULL',
    ).run(threadId, nowIso, input.ownerId);
    appendEventLog(db, {
      eventType: 'board.updated',
      entityType: 'board',
      entityId: input.ownerId,
      payload: { board_id: input.ownerId, workspace_thread_id: threadId },
      createdAt: nowIso,
    });
    return { threadId, created: true };
  });
}

export function setWorkspaceThreadArchived(
  db: DatabaseSync,
  input: {
    readonly workspaceThreadId: string;
    readonly archived: boolean;
    readonly nowIso?: string | undefined;
  },
): void {
  const nowIso = input.nowIso ?? new Date().toISOString();
  db.prepare(
    `UPDATE threads SET archived_at = ?, updated_at = ? WHERE id = ? AND kind = 'workspace'`,
  ).run(input.archived ? nowIso : null, nowIso, input.workspaceThreadId);
}

export function setGoalWorkspaceThreadsArchived(
  db: DatabaseSync,
  input: {
    readonly goalIds: readonly string[];
    readonly archived: boolean;
    readonly nowIso?: string | undefined;
  },
): void {
  if (input.goalIds.length === 0) return;
  const nowIso = input.nowIso ?? new Date().toISOString();
  return withImmediateTxIfNeeded(db, () => {
    const placeholders = input.goalIds.map(() => '?').join(',');
    const rows = (
      input.archived
        ? db
            .prepare(
              `SELECT id AS goal_id, workspace_thread_id FROM goals
               WHERE id IN (${placeholders}) AND workspace_thread_id IS NOT NULL`,
            )
            .all(...input.goalIds)
        : db
            .prepare(
              `SELECT id AS goal_id, workspace_thread_id FROM goals
               WHERE id IN (${placeholders}) AND workspace_thread_id IS NOT NULL
                 AND status = 'active'`,
            )
            .all(...input.goalIds)
    ) as Array<{ goal_id: string; workspace_thread_id: string }>;
    for (const row of rows) {
      if (!input.archived && goalLifecycleReadOnly(db, row.goal_id)) continue;
      setWorkspaceThreadArchived(db, {
        workspaceThreadId: row.workspace_thread_id,
        archived: input.archived,
        nowIso,
      });
    }
  });
}

function closeBoardRoutines(
  db: DatabaseSync,
  input: { readonly boardId: string; readonly nowIso: string; readonly reason: string },
): void {
  const rows = db
    .prepare(
      `SELECT id, enabled, paused_by, resume_enabled FROM routines
       WHERE json_valid(config_json) = 1
         AND json_extract(config_json, '$.board_id') = ?
       ORDER BY created_at ASC`,
    )
    .all(input.boardId) as Array<{
    id: string;
    enabled: number;
    paused_by: string | null;
    resume_enabled: number | null;
  }>;
  for (const routine of rows) {
    if (routine.paused_by === 'goal_lifecycle') continue;
    const resumeEnabled = routine.enabled === 1 ? 1 : 0;
    db.prepare(
      "UPDATE routines SET enabled = 0, paused_by = 'goal_lifecycle', resume_enabled = ? WHERE id = ?",
    ).run(resumeEnabled, routine.id);
    appendEventLog(db, {
      eventType: 'routine.updated',
      entityType: 'routine',
      entityId: routine.id,
      payload: {
        routine_id: routine.id,
        board_id: input.boardId,
        enabled: false,
        paused_reason: input.reason,
        closed_by_board: true,
      },
      createdAt: input.nowIso,
    });
  }
}

function reopenBoardRoutines(
  db: DatabaseSync,
  input: { readonly boardId: string; readonly nowIso: string },
): void {
  const rows = db
    .prepare(
      `SELECT r.id, r.resume_enabled FROM routines r
       JOIN boards b ON b.id = ?
       WHERE json_valid(r.config_json) = 1
         AND json_extract(r.config_json, '$.board_id') = b.id
         AND r.paused_by = 'goal_lifecycle'
         AND b.deleted_at IS NULL
       ORDER BY r.created_at ASC`,
    )
    .all(input.boardId) as Array<{ id: string; resume_enabled: number | null }>;
  for (const routine of rows) {
    const enabled = routine.resume_enabled === 1 ? 1 : 0;
    db.prepare(
      'UPDATE routines SET enabled = ?, paused_by = NULL, resume_enabled = NULL WHERE id = ?',
    ).run(enabled, routine.id);
    appendEventLog(db, {
      eventType: 'routine.updated',
      entityType: 'routine',
      entityId: routine.id,
      payload: {
        routine_id: routine.id,
        board_id: input.boardId,
        enabled: enabled === 1,
        reopened_by_board: true,
      },
      createdAt: input.nowIso,
    });
  }
}

function deleteBoardRoutines(
  db: DatabaseSync,
  input: { readonly boardId: string; readonly nowIso: string },
): string[] {
  const rows = db
    .prepare(
      `SELECT id, title FROM routines
       WHERE json_valid(config_json) = 1
         AND json_extract(config_json, '$.board_id') = ?`,
    )
    .all(input.boardId) as Array<{ id: string; title: string }>;
  if (rows.length === 0) return [];
  const ids = rows.map((row) => row.id);
  const placeholders = ids.map(() => '?').join(',');
  db.prepare(
    `UPDATE autonomy_grants SET revoked_at = COALESCE(revoked_at, ?)
     WHERE revoked_at IS NULL
       AND json_valid(constraints_json)
       AND json_extract(constraints_json, '$.routine_id') IN (${placeholders})`,
  ).run(input.nowIso, ...ids);
  db.prepare(`UPDATE runs SET routine_id = NULL WHERE routine_id IN (${placeholders})`).run(...ids);
  db.prepare(`DELETE FROM routines WHERE id IN (${placeholders})`).run(...ids);
  for (const row of rows) {
    appendEventLog(db, {
      eventType: 'routine.updated',
      entityType: 'routine',
      entityId: row.id,
      payload: {
        routine_id: row.id,
        title: row.title,
        board_id: input.boardId,
        deleted_by_board_id: input.boardId,
      },
      isTombstone: true,
      createdAt: input.nowIso,
    });
  }
  return ids;
}

export function archiveBoardLifecycle(
  db: DatabaseSync,
  input: { readonly boardId: string; readonly nowIso?: string | undefined },
): void {
  const nowIso = input.nowIso ?? new Date().toISOString();
  withImmediateTxIfNeeded(db, () => {
    const board = db
      .prepare('SELECT workspace_thread_id FROM boards WHERE id = ?')
      .get(input.boardId) as { workspace_thread_id: string | null } | undefined;
    if (!board) return;
    if (board.workspace_thread_id) {
      setWorkspaceThreadArchived(db, {
        workspaceThreadId: board.workspace_thread_id,
        archived: true,
        nowIso,
      });
    }
    closeBoardRoutines(db, { boardId: input.boardId, nowIso, reason: 'board_trashed' });
  });
}

export function restoreBoardLifecycle(
  db: DatabaseSync,
  input: { readonly boardId: string; readonly nowIso?: string | undefined },
): void {
  const nowIso = input.nowIso ?? new Date().toISOString();
  withImmediateTxIfNeeded(db, () => {
    const board = db
      .prepare('SELECT workspace_thread_id FROM boards WHERE id = ?')
      .get(input.boardId) as { workspace_thread_id: string | null } | undefined;
    if (!board) return;
    if (board.workspace_thread_id) {
      setWorkspaceThreadArchived(db, {
        workspaceThreadId: board.workspace_thread_id,
        archived: false,
        nowIso,
      });
    }
    reopenBoardRoutines(db, { boardId: input.boardId, nowIso });
  });
}

function cleanupWorkspaceThreadSideRows(
  db: DatabaseSync,
  input: {
    readonly threadIds: readonly string[];
    readonly runIds: readonly string[];
    readonly nowIso: string;
  },
): void {
  if (input.threadIds.length === 0 && input.runIds.length === 0) return;
  if (input.threadIds.length > 0) {
    const placeholders = input.threadIds.map(() => '?').join(',');
    db.prepare(`DELETE FROM messages_fts WHERE thread_id IN (${placeholders})`).run(
      ...input.threadIds,
    );
    db.prepare(`DELETE FROM messages_search_fts WHERE thread_id IN (${placeholders})`).run(
      ...input.threadIds,
    );
  }
  const approvalIdSet = new Set<string>();
  if (input.runIds.length > 0) {
    const runPlaceholders = input.runIds.map(() => '?').join(',');
    const approvalRows = db
      .prepare(`SELECT id FROM approvals WHERE run_id IN (${runPlaceholders})`)
      .all(...input.runIds) as Array<{ id: string }>;
    for (const row of approvalRows) approvalIdSet.add(row.id);
  }
  if (input.threadIds.length > 0) {
    // Cards hosted by the removed workspace thread may still reference a pending approval whose
    // run row was already detached; expire those approvals too before the cards cascade away.
    const threadPlaceholders = input.threadIds.map(() => '?').join(',');
    const cardApprovals = db
      .prepare(
        `SELECT DISTINCT approval_id AS id FROM interaction_cards
         WHERE thread_id IN (${threadPlaceholders}) AND approval_id IS NOT NULL`,
      )
      .all(...input.threadIds) as Array<{ id: string }>;
    for (const row of cardApprovals) approvalIdSet.add(row.id);
  }
  const approvalIds = [...approvalIdSet];
  if (approvalIds.length > 0) {
    const placeholders = approvalIds.map(() => '?').join(',');
    db.prepare(
      `UPDATE approvals SET status = 'expired', decided_at = COALESCE(decided_at, ?)
       WHERE status = 'pending' AND id IN (${placeholders})`,
    ).run(input.nowIso, ...approvalIds);
  }

  const cardClauses: string[] = [];
  const cardArgs: Array<string | number> = [];
  if (input.runIds.length > 0) {
    cardClauses.push(`run_id IN (${input.runIds.map(() => '?').join(',')})`);
    cardArgs.push(...input.runIds);
  }
  if (input.threadIds.length > 0) {
    cardClauses.push(`thread_id IN (${input.threadIds.map(() => '?').join(',')})`);
    cardArgs.push(...input.threadIds);
  }
  if (approvalIds.length > 0) {
    cardClauses.push(`approval_id IN (${approvalIds.map(() => '?').join(',')})`);
    cardArgs.push(...approvalIds);
  }
  if (cardClauses.length > 0) {
    db.prepare(
      `UPDATE interaction_cards
       SET status = 'dismissed', resolved_at = COALESCE(resolved_at, ?), updated_at = ?
       WHERE status = 'pending' AND (${cardClauses.join(' OR ')})`,
    ).run(input.nowIso, input.nowIso, ...cardArgs);
  }

  const attentionRefs = [...input.runIds, ...approvalIds];
  if (attentionRefs.length > 0) {
    const refPlaceholders = attentionRefs.map(() => '?').join(',');
    db.prepare(
      `UPDATE attention_queue
       SET resolved_at = COALESCE(resolved_at, ?),
           suppressed_reason = COALESCE(suppressed_reason, 'workspace_deleted')
       WHERE resolved_at IS NULL AND ref_id IN (${refPlaceholders})`,
    ).run(input.nowIso, ...attentionRefs);
  }
  if (input.runIds.length > 0) {
    db.prepare(
      `UPDATE human_checkpoints
       SET status = 'cancelled', updated_at = ?
       WHERE status = 'pending' AND run_id IN (${input.runIds.map(() => '?').join(',')})`,
    ).run(input.nowIso, ...input.runIds);
  }
}

function scheduleDirRemoval(db: DatabaseSync, dataDir: string, relDirs: readonly string[]): void {
  const remove = () => {
    for (const rel of relDirs) {
      try {
        const abs = resolveWithinDataRoot(dataDir, rel);
        if (existsSync(abs)) {
          const st = lstatSync(abs);
          if (!st.isSymbolicLink() && st.isDirectory())
            rmSync(abs, { recursive: true, force: true });
        }
      } catch {
        // Best effort; housekeeping GC removes remaining unreachable blobs.
      }
    }
  };
  if (isInImmediateTx(db)) onImmediateTxCommit(db, remove);
  else remove();
}

export interface DeleteGoalWorkspaceResourcesInput {
  readonly goalIds: readonly string[];
  readonly dataDir?: string | undefined;
  readonly nowIso: string;
  readonly actor?: string | undefined;
}

/** Removes workspace document search projections and pending entries for deleted Goals. */
export function clearGoalSearchProjectionRows(db: DatabaseSync, goalIds: readonly string[]): void {
  if (goalIds.length === 0) return;
  const placeholders = goalIds.map(() => '?').join(',');
  const hasTable = (name: string): boolean =>
    Boolean(
      db
        .prepare(
          "SELECT 1 AS present FROM sqlite_master WHERE type IN ('table', 'view') AND name = ?",
        )
        .get(name),
    );
  if (hasTable('goal_workspace_readme')) {
    db.prepare(`DELETE FROM goal_workspace_readme WHERE goal_id IN (${placeholders})`).run(
      ...goalIds,
    );
  }
  if (hasTable('workspace_search_fts')) {
    db.prepare(`DELETE FROM workspace_search_fts WHERE goal_id IN (${placeholders})`).run(
      ...goalIds,
    );
  }
  if (hasTable('search_index_pending')) {
    try {
      db.prepare(
        `DELETE FROM search_index_pending
         WHERE entity_kind = 'workspace_file' AND entity_id IN (${placeholders})`,
      ).run(...goalIds);
    } catch {
      // Queue CHECK kinds may predate migration 0044; projection cleanup still runs on flush.
    }
  }
}

/**
 * Cleans workspace threads, app_kv, and disk blob directories for a Goal subtree before the
 * Goals themselves are deleted. Must be called inside the permanent-deletion transaction.
 * Historical workspace runs are reparented to a visible main/branch origin thread first.
 */
export function deleteGoalWorkspaceResources(
  db: DatabaseSync,
  input: DeleteGoalWorkspaceResourcesInput,
): {
  readonly workspaceThreadIds: string[];
  readonly reparentedRunCount: number;
  readonly clearedAppKvRows: number;
} {
  if (input.goalIds.length === 0) {
    return { workspaceThreadIds: [], reparentedRunCount: 0, clearedAppKvRows: 0 };
  }
  for (const goalId of input.goalIds) validateOwnerId(goalId);
  const placeholders = input.goalIds.map(() => '?').join(',');
  clearGoalSearchProjectionRows(db, input.goalIds);
  const goalRows = db
    .prepare(`SELECT id, thread_id, workspace_thread_id FROM goals WHERE id IN (${placeholders})`)
    .all(...input.goalIds) as Array<{
    id: string;
    thread_id: string;
    workspace_thread_id: string | null;
  }>;
  const workspaceThreadIds = goalRows
    .map((row) => row.workspace_thread_id)
    .filter((id): id is string => Boolean(id));
  let reparentedRunCount = 0;
  if (workspaceThreadIds.length > 0) {
    const wsPlaceholders = workspaceThreadIds.map(() => '?').join(',');
    const active = db
      .prepare(
        `SELECT COUNT(*) AS cnt FROM runs
         WHERE thread_id IN (${wsPlaceholders})
           AND status IN ('queued','running','awaiting_approval','awaiting_user','paused')`,
      )
      .get(...workspaceThreadIds) as { cnt: number };
    if (active.cnt > 0) {
      throw new AiloraError(
        'ERR_CONFLICT',
        'Goal workspace has active or paused runs; stop or finish them before permanent deletion',
        { details: { active_runs: active.cnt } },
      );
    }
    // Capture run IDs before reparenting so pending approvals/cards/attention tied to those
    // historical runs are still found and resolved after the thread moves.
    const historicalRunIds = (
      db
        .prepare(`SELECT id FROM runs WHERE thread_id IN (${wsPlaceholders})`)
        .all(...workspaceThreadIds) as Array<{ id: string }>
    ).map((row) => row.id);
    for (const goal of goalRows) {
      if (!goal.workspace_thread_id) continue;
      const originThreadId = resolveVisibleOriginThread(db, goal.thread_id);
      const res = db
        .prepare('UPDATE runs SET thread_id = ?, updated_at = ? WHERE thread_id = ?')
        .run(originThreadId, input.nowIso, goal.workspace_thread_id);
      const count = Number(res.changes);
      if (count > 0) {
        reparentedRunCount += count;
        appendAuditLog(db, {
          actor: input.actor ?? 'system:goal-workspace',
          plane: 'db',
          action: 'workspace.runs_reparented',
          targetRef: goal.workspace_thread_id,
          metadata: {
            goal_id: goal.id,
            from_thread_id: goal.workspace_thread_id,
            to_thread_id: originThreadId,
            run_count: count,
          },
          timestamp: input.nowIso,
        });
      }
    }
    cleanupWorkspaceThreadSideRows(db, {
      threadIds: workspaceThreadIds,
      runIds: historicalRunIds,
      nowIso: input.nowIso,
    });
    // Clear owner bindings first so FK SET NULL does not depend on cascade order; then remove
    // the hidden workspace threads (messages/episodes/cards cascade as intended).
    db.prepare(`UPDATE goals SET workspace_thread_id = NULL WHERE id IN (${placeholders})`).run(
      ...input.goalIds,
    );
    db.prepare(`DELETE FROM threads WHERE id IN (${wsPlaceholders})`).run(...workspaceThreadIds);
  }

  const appKvClear = db
    .prepare(`DELETE FROM app_kv WHERE owner_kind = 'goal' AND owner_id IN (${placeholders})`)
    .run(...input.goalIds);
  for (const goalId of input.goalIds) {
    const prefix = `goal_ws_idem:${goalId}:`;
    db.prepare('DELETE FROM system_meta WHERE substr(key, 1, length(?)) = ?').run(prefix, prefix);
  }
  if (input.dataDir) {
    scheduleDirRemoval(
      db,
      input.dataDir,
      input.goalIds.flatMap((id) => [`data/goals/${id}`, `data/workspaces/goal/${id}`]),
    );
  }
  return {
    workspaceThreadIds,
    reparentedRunCount,
    clearedAppKvRows: Number(appKvClear.changes),
  };
}

function resolveVisibleOriginThread(
  db: DatabaseSync,
  candidate: string | null | undefined,
): string {
  const main = db.prepare("SELECT id FROM threads WHERE id = 'thread_main'").get() as
    { id: string } | undefined;
  if (candidate) {
    const row = db
      .prepare("SELECT id FROM threads WHERE id = ? AND kind IN ('main','branch')")
      .get(candidate) as { id: string } | undefined;
    if (row) return row.id;
  }
  return main?.id ?? 'thread_main';
}

export function isActiveWorkspaceRunConflict(error: unknown): boolean {
  return (
    error instanceof AiloraError &&
    error.code === 'ERR_CONFLICT' &&
    typeof error.details?.['active_runs'] === 'number'
  );
}

export function deleteBoardWorkspaceResources(
  db: DatabaseSync,
  input: {
    readonly boardId: string;
    readonly dataDir?: string | undefined;
    readonly nowIso: string;
    readonly actor?: string | undefined;
    readonly preserveThreadBindings?: boolean | undefined;
  },
): {
  readonly workspaceThreadId: string | null;
  readonly reparentedRunCount: number;
  readonly clearedAppKvRows: number;
  readonly deletedRoutineIds: string[];
} {
  validateOwnerId(input.boardId);
  const board = db
    .prepare(`SELECT id, workspace_thread_id, source_run_id FROM boards WHERE id = ?`)
    .get(input.boardId) as
    { id: string; workspace_thread_id: string | null; source_run_id: string | null } | undefined;
  if (!board) {
    return {
      workspaceThreadId: null,
      reparentedRunCount: 0,
      clearedAppKvRows: 0,
      deletedRoutineIds: [],
    };
  }
  validateOwnerId(board.id);
  let reparentedRunCount = 0;
  if (board.workspace_thread_id) {
    const active = db
      .prepare(
        `SELECT COUNT(*) AS cnt FROM runs
         WHERE thread_id = ? AND status IN ('queued','running','awaiting_approval','awaiting_user','paused')`,
      )
      .get(board.workspace_thread_id) as { cnt: number };
    if (active.cnt > 0) {
      throw new AiloraError(
        'ERR_CONFLICT',
        'App workspace has active or paused runs; stop or finish them before permanent deletion',
        { details: { active_runs: active.cnt } },
      );
    }
    let originCandidate: string | null = null;
    if (board.source_run_id) {
      const runRow = db
        .prepare('SELECT thread_id FROM runs WHERE id = ?')
        .get(board.source_run_id) as { thread_id: string } | undefined;
      originCandidate = runRow?.thread_id ?? null;
    }
    const historicalRunIds = (
      db
        .prepare('SELECT id FROM runs WHERE thread_id = ?')
        .all(board.workspace_thread_id) as Array<{ id: string }>
    ).map((row) => row.id);
    const originThreadId = resolveVisibleOriginThread(db, originCandidate);
    const res = db
      .prepare('UPDATE runs SET thread_id = ?, updated_at = ? WHERE thread_id = ?')
      .run(originThreadId, input.nowIso, board.workspace_thread_id);
    reparentedRunCount = Number(res.changes);
    if (reparentedRunCount > 0) {
      appendAuditLog(db, {
        actor: input.actor ?? 'system:board-workspace',
        plane: 'db',
        action: 'workspace.runs_reparented',
        targetRef: board.workspace_thread_id,
        metadata: {
          board_id: board.id,
          from_thread_id: board.workspace_thread_id,
          to_thread_id: originThreadId,
          run_count: reparentedRunCount,
        },
        timestamp: input.nowIso,
      });
    }
    cleanupWorkspaceThreadSideRows(db, {
      threadIds: [board.workspace_thread_id],
      runIds: historicalRunIds,
      nowIso: input.nowIso,
    });
    if (!input.preserveThreadBindings) {
      db.prepare('UPDATE boards SET workspace_thread_id = NULL WHERE id = ?').run(board.id);
    }
    db.prepare('DELETE FROM threads WHERE id = ?').run(board.workspace_thread_id);
  }
  const deletedRoutineIds = deleteBoardRoutines(db, {
    boardId: input.boardId,
    nowIso: input.nowIso,
  });
  const cleared = db
    .prepare("DELETE FROM app_kv WHERE owner_kind = 'board' AND owner_id = ?")
    .run(input.boardId);
  if (input.dataDir) {
    scheduleDirRemoval(db, input.dataDir, [`data/workspaces/board/${input.boardId}`]);
  }
  return {
    workspaceThreadId: board.workspace_thread_id,
    reparentedRunCount,
    clearedAppKvRows: Number(cleared.changes),
    deletedRoutineIds,
  };
}

function readJsonCompactedSummary(raw: string): {
  compacted: boolean;
  window?: string;
  bucket?: string;
  count: number;
} {
  const parsed = parseJsonPreservingOverflow(raw);
  if (
    parsed.ok &&
    parsed.value &&
    typeof parsed.value === 'object' &&
    !Array.isArray(parsed.value)
  ) {
    const obj = parsed.value as Record<string, unknown>;
    if (obj['__ailora_compacted__'] === true) {
      return {
        compacted: true,
        ...(typeof obj['window'] === 'string' ? { window: obj['window'] } : {}),
        ...(typeof obj['bucket'] === 'string' ? { bucket: obj['bucket'] } : {}),
        count: typeof obj['count'] === 'number' ? obj['count'] : 1,
      };
    }
  }
  return { compacted: false, count: 1 };
}

function telemetryBaseKey(key: string): string {
  return key.replace(/@(?:day|week|month):[^@]+$/, '');
}

function isoWeekBucket(date: Date): string {
  const tmp = new Date(Date.UTC(date.getUTCFullYear(), date.getUTCMonth(), date.getUTCDate()));
  const dayNum = tmp.getUTCDay() || 7;
  tmp.setUTCDate(tmp.getUTCDate() + 4 - dayNum);
  const yearStart = new Date(Date.UTC(tmp.getUTCFullYear(), 0, 1));
  const week = Math.ceil(((tmp.getTime() - yearStart.getTime()) / 86400000 + 1) / 7);
  return `${tmp.getUTCFullYear()}-W${String(week).padStart(2, '0')}`;
}

function aggregateTelemetry(input: { db: DatabaseSync; nowMs: number; dryRun: boolean }): number {
  const cutoff7 = new Date(input.nowMs - 7 * 24 * 60 * 60 * 1000).toISOString();
  const cutoff30 = new Date(input.nowMs - 30 * 24 * 60 * 60 * 1000).toISOString();
  const cutoff90 = new Date(input.nowMs - 90 * 24 * 60 * 60 * 1000).toISOString();
  const rows = input.db
    .prepare(
      `SELECT owner_kind, owner_id, key, value_json, bytes, updated_at FROM app_kv
       WHERE data_class = 'telemetry_snapshot' AND updated_at <= ?
       ORDER BY updated_at ASC, rowid ASC`,
    )
    .all(cutoff7) as Array<{
    owner_kind: WorkspaceOwnerKind;
    owner_id: string;
    key: string;
    value_json: string;
    bytes: number;
    updated_at: string;
  }>;
  if (rows.length === 0) return 0;

  interface Group {
    readonly ownerKind: WorkspaceOwnerKind;
    readonly ownerId: string;
    readonly baseKey: string;
    readonly window: 'day' | 'week' | 'month';
    readonly bucket: string;
    readonly rows: typeof rows;
  }
  const groups = new Map<string, Group>();
  for (const row of rows) {
    const summary = readJsonCompactedSummary(row.value_json);
    const window: 'day' | 'week' | 'month' =
      row.updated_at <= cutoff90 ? 'month' : row.updated_at <= cutoff30 ? 'week' : 'day';
    const baseKey = telemetryBaseKey(row.key);
    const bucket =
      window === 'day'
        ? row.updated_at.slice(0, 10)
        : window === 'week'
          ? isoWeekBucket(new Date(row.updated_at))
          : row.updated_at.slice(0, 7);
    if (summary.compacted && summary.window === window && summary.bucket === bucket) continue;
    const groupKey = `${row.owner_kind}|${row.owner_id}|${baseKey}|${window}|${bucket}`;
    const existing = groups.get(groupKey);
    if (existing) existing.rows.push(row);
    else {
      groups.set(groupKey, {
        ownerKind: row.owner_kind,
        ownerId: row.owner_id,
        baseKey,
        window,
        bucket,
        rows: [row],
      });
    }
  }
  if (groups.size === 0) return 0;
  const existingRow = input.db.prepare(
    'SELECT data_class, updated_at FROM app_kv WHERE owner_kind = ? AND owner_id = ? AND key = ?',
  );
  const prepared: Array<{
    readonly group: Group;
    readonly summaryKey: string;
    readonly summaryValue: string;
    readonly lastAt: string;
  }> = [];
  const claimedSummaryKeys = new Set<string>();
  for (const group of groups.values()) {
    const firstAt = group.rows[0]!.updated_at;
    const lastAt = group.rows[group.rows.length - 1]!.updated_at;
    let totalCount = 0;
    let totalBytes = 0;
    for (const row of group.rows) {
      const summary = readJsonCompactedSummary(row.value_json);
      totalCount += Math.max(1, summary.count);
      totalBytes += row.bytes;
    }
    const summaryValue = JSON.stringify({
      __ailora_compacted__: true,
      window: group.window,
      bucket: group.bucket,
      count: totalCount,
      first_updated_at: firstAt,
      last_updated_at: lastAt,
      source_bytes: totalBytes,
    });
    const summaryKey = `${group.baseKey}@${group.window}:${group.bucket}`.slice(0, 128);
    const coveredKeys = new Set(group.rows.map((row) => row.key));
    const existing = existingRow.get(group.ownerKind, group.ownerId, summaryKey) as
      { data_class: string; updated_at: string } | undefined;
    // Never overwrite user_data/cache rows or telemetry rows outside this covered group.
    if (
      existing &&
      (existing.data_class !== 'telemetry_snapshot' || !coveredKeys.has(summaryKey))
    ) {
      continue;
    }
    const claimKey = `${group.ownerKind}|${group.ownerId}|${summaryKey}`;
    if (claimedSummaryKeys.has(claimKey)) continue;
    claimedSummaryKeys.add(claimKey);
    prepared.push({ group, summaryKey, summaryValue, lastAt });
  }
  if (input.dryRun) {
    let count = 0;
    for (const plan of prepared) count += plan.group.rows.length;
    return count;
  }
  let compacted = 0;
  for (const plan of prepared) {
    const { group, summaryKey, summaryValue, lastAt } = plan;
    // Delete only the covered telemetry rows and insert one transparent aggregate row.
    for (const row of group.rows) {
      input.db
        .prepare(
          `DELETE FROM app_kv
           WHERE owner_kind = ? AND owner_id = ? AND key = ? AND data_class = 'telemetry_snapshot'`,
        )
        .run(row.owner_kind, row.owner_id, row.key);
    }
    input.db
      .prepare(
        `INSERT INTO app_kv
           (owner_kind, owner_id, key, value_json, data_class, bytes, version, updated_at)
         VALUES (?, ?, ?, ?, 'telemetry_snapshot', ?, 1, ?)`,
      )
      .run(
        group.ownerKind,
        group.ownerId,
        summaryKey,
        summaryValue,
        Buffer.byteLength(summaryValue, 'utf8'),
        lastAt,
      );
    compacted += group.rows.length;
  }
  return compacted;
}

function collectReferencedBlobs(db: DatabaseSync): {
  readonly workspace: Set<string>;
  readonly goals: Set<string>;
} {
  const workspace = new Set<string>();
  const goals = new Set<string>();
  // Parse every row rather than matching a literal marker with SQL LIKE: JSON Unicode escapes
  // (for example `\u005f`) still decode to a valid spill pointer and must protect its blob.
  const kvRows = db.prepare('SELECT owner_kind, owner_id, value_json FROM app_kv').all() as Array<{
    owner_kind: WorkspaceOwnerKind;
    owner_id: string;
    value_json: string;
  }>;
  for (const row of kvRows) {
    const pointer = parseAppKvSpillPointerShape(row.value_json);
    if (pointer && pointer.bytes > APP_KV_SPILL_THRESHOLD_BYTES) {
      workspace.add(`${row.owner_kind}/${row.owner_id}/${pointer.sha256}`);
    }
  }
  const goalRows = db.prepare('SELECT goal_id, blob_sha256 FROM goal_files').all() as Array<{
    goal_id: string;
    blob_sha256: string;
  }>;
  for (const row of goalRows) goals.add(`${row.goal_id}/${row.blob_sha256}`);
  return { workspace, goals };
}

function gcBlobDirs(input: {
  dataDir: string;
  rootRel: string;
  protectedSet: ReadonlySet<string>;
  dryRun: boolean;
  nestedOwnerKind?: boolean | undefined;
}): number {
  const rootAbs = resolveWithinDataRoot(input.dataDir, input.rootRel);
  if (!existsSync(rootAbs)) return 0;
  let removed = 0;
  const visitOwner = (ownerDir: string, ownerKey: string, depth: number): void => {
    if (depth > 0) {
      if (!existsSync(ownerDir)) return;
      const dirEntries = readdirSync(ownerDir, { withFileTypes: true }).filter((entry) =>
        entry.isDirectory(),
      );
      for (const child of dirEntries) {
        if (child.isSymbolicLink()) continue;
        visitOwner(join(ownerDir, child.name), `${ownerKey}/${child.name}`, depth - 1);
      }
      return;
    }
    const blobsDir = join(ownerDir, 'blobs');
    if (!existsSync(blobsDir)) return;
    const st = lstatSync(blobsDir);
    if (st.isSymbolicLink() || !st.isDirectory()) return;
    for (const entry of readdirSync(blobsDir, { withFileTypes: true })) {
      if (!entry.isFile()) continue;
      const key = `${ownerKey}/${entry.name}`;
      if (input.protectedSet.has(key)) continue;
      if (!input.dryRun) {
        try {
          rmSync(join(blobsDir, entry.name), { force: true });
        } catch {
          continue;
        }
      }
      removed += 1;
    }
  };
  const owners = readdirSync(rootAbs, { withFileTypes: true }).filter((entry) =>
    entry.isDirectory(),
  );
  for (const owner of owners) {
    if (owner.isSymbolicLink()) continue;
    visitOwner(join(rootAbs, owner.name), owner.name, input.nestedOwnerKind ? 1 : 0);
  }
  return removed;
}

export interface WorkspaceMaintenanceReport {
  readonly clearedCacheRows: number;
  readonly compactedTelemetryRows: number;
  readonly removedWorkspaceBlobs: number;
  readonly removedGoalBlobs: number;
  readonly diskUsedRatio: number;
  readonly writeProtected: boolean;
}

/**
 * Silent automatic maintenance (called by housekeeping): clears rebuildable `cache` rows,
 * tier-compacts `telemetry_snapshot` (7d full -> daily -> weekly -> monthly), and GCs only
 * unreachable blobs while protecting every blob still referenced by app_kv pointers or
 * goal_files. `user_data` rows and collection items are never auto-deleted.
 */
export function runWorkspaceMaintenance(input: {
  readonly db: DatabaseSync;
  readonly dataDir: string;
  readonly nowMs?: number | undefined;
  readonly dryRun?: boolean | undefined;
  readonly diskUsedRatioFn?: (() => number) | undefined;
}): WorkspaceMaintenanceReport {
  const nowMs = input.nowMs ?? Date.now();
  const dryRun = input.dryRun === true;
  const ratio = input.diskUsedRatioFn
    ? input.diskUsedRatioFn()
    : defaultDiskUsedRatio(input.dataDir);
  const result = withImmediateTxIfNeeded(input.db, () => {
    if (dryRun) {
      const cache = input.db
        .prepare("SELECT COUNT(*) AS cnt FROM app_kv WHERE data_class = 'cache'")
        .get() as { cnt: number };
      const telemetry = aggregateTelemetry({ db: input.db, nowMs, dryRun: true });
      return {
        clearedCacheRows: Number(cache.cnt),
        compactedTelemetryRows: telemetry,
        removedWorkspaceBlobs: 0,
        removedGoalBlobs: 0,
      };
    }
    const cache = input.db.prepare("DELETE FROM app_kv WHERE data_class = 'cache'").run();
    const compactedTelemetry = aggregateTelemetry({ db: input.db, nowMs, dryRun: false });
    return {
      clearedCacheRows: Number(cache.changes),
      compactedTelemetryRows: compactedTelemetry,
      removedWorkspaceBlobs: 0,
      removedGoalBlobs: 0,
    };
  });
  const referenced = collectReferencedBlobs(input.db);
  const removedWorkspaceBlobs = gcBlobDirs({
    dataDir: input.dataDir,
    rootRel: 'data/workspaces',
    protectedSet: referenced.workspace,
    dryRun,
    nestedOwnerKind: true,
  });
  const removedGoalBlobs = gcBlobDirs({
    dataDir: input.dataDir,
    rootRel: 'data/goals',
    protectedSet: referenced.goals,
    dryRun,
  });
  return {
    ...result,
    removedWorkspaceBlobs,
    removedGoalBlobs,
    diskUsedRatio: ratio,
    writeProtected: ratio * 100 >= DISK_CRIT_PCT,
  };
}

export function readDiskUsageRatio(dataDir: string): number {
  return defaultDiskUsedRatio(dataDir);
}

export function workspaceDataRootsForReset(): readonly string[] {
  return ['data/goals', 'data/workspaces'];
}

export function getOwnerWorkspaceThreadId(
  db: DatabaseSync,
  ownerKind: WorkspaceOwnerKind,
  ownerId: string,
): string | null {
  const row = (
    ownerKind === 'goal'
      ? db.prepare('SELECT workspace_thread_id FROM goals WHERE id = ?').get(ownerId)
      : db.prepare('SELECT workspace_thread_id FROM boards WHERE id = ?').get(ownerId)
  ) as { workspace_thread_id: string | null } | undefined;
  return row?.workspace_thread_id ?? null;
}

export function ownerExists(
  db: DatabaseSync,
  ownerKind: WorkspaceOwnerKind,
  ownerId: string,
): boolean {
  if (ownerKind === 'goal') {
    return Boolean(db.prepare('SELECT 1 FROM goals WHERE id = ?').get(ownerId));
  }
  return Boolean(db.prepare('SELECT 1 FROM boards WHERE id = ?').get(ownerId));
}

export function statDataFileBytes(path: string): number {
  try {
    return statSync(path).size;
  } catch {
    return 0;
  }
}

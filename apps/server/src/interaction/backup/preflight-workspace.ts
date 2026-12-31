import { createHash } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import { AiloraError, AppIconSpecSchema } from '@ailora/protocol';
import {
  APP_KV_SPILL_THRESHOLD_BYTES,
  GOAL_WORKSPACE_README_MAX_BYTES,
  assertGoalWorkspaceReadmeRecord,
  makeAppKvSpillPointer,
  parseAppKvSpillPointer,
  parseAppKvSpillPointerShape,
  parseJsonPreservingOverflow,
  stringifyJsonPreservingOverflow,
  validateGoalWorkspacePath,
  workspaceBlobRelPath,
} from '../../db/index.js';
import { validateBackupOwnerId, type BackupScope } from './types.js';

export function validateRestoredWorkspaceBindings(
  db: DatabaseSync,
  scopeSet: ReadonlySet<BackupScope>,
  threads: readonly Record<string, unknown>[],
  goals: readonly Record<string, unknown>[],
  boards: readonly Record<string, unknown>[],
): void {
  const threadKinds = new Map<string, string>();
  const existingThreads = db.prepare('SELECT id, kind FROM threads').all() as Array<{
    id: string;
    kind: string;
  }>;
  for (const row of existingThreads) threadKinds.set(row.id, row.kind);
  if (scopeSet.has('conversations')) {
    for (const t of threads) {
      const id = String(t['id'] ?? '');
      if (id) threadKinds.set(id, String(t['kind'] ?? 'branch'));
    }
  }
  // Owner ids become disk path segments during CAS restore/delete; reject path-like ids before
  // any blob write or database mutation can use them.
  for (const g of goals) validateBackupOwnerId('Goal', g['id']);
  for (const b of boards) validateBackupOwnerId('App', b['id']);
  // Validate Goal parent references before mutation: reject non-string/malformed parents and
  // cycles so restored hierarchies stay finite for subtree lifecycle operations.
  const goalParentMap = new Map<string, string | null>();
  for (const g of goals) {
    const goalId = String(g['id']);
    const rawParent = g['parent_id'];
    if (rawParent !== null && rawParent !== undefined && typeof rawParent !== 'string') {
      throw new AiloraError('ERR_VALIDATION', `Backup Goal "${goalId}" has an invalid parent_id`);
    }
    const parentId =
      typeof rawParent === 'string' && rawParent.length > 0 && rawParent !== goalId
        ? rawParent
        : null;
    goalParentMap.set(goalId, parentId);
  }
  for (const goalId of goalParentMap.keys()) {
    const seen = new Set<string>();
    let cursor: string | null | undefined = goalId;
    while (cursor && goalParentMap.has(cursor)) {
      if (seen.has(cursor)) {
        throw new AiloraError(
          'ERR_VALIDATION',
          `Backup Goal "${goalId}" parent hierarchy contains a cycle`,
        );
      }
      seen.add(cursor);
      cursor = goalParentMap.get(cursor) ?? null;
    }
  }
  const restoredGoalIds = new Set(goals.map((g) => String(g['id'] ?? '')));
  const restoredBoardIds = new Set(boards.map((b) => String(b['id'] ?? '')));
  const bindings: Array<{
    ownerKind: 'goal' | 'board';
    ownerId: string;
    threadId: string;
  }> = [];
  for (const g of goals) {
    const ws = g['workspace_thread_id'];
    if (typeof ws === 'string' && ws.length > 0) {
      bindings.push({ ownerKind: 'goal', ownerId: String(g['id']), threadId: ws });
    }
  }
  for (const b of boards) {
    const ws = b['workspace_thread_id'];
    if (typeof ws === 'string' && ws.length > 0) {
      bindings.push({ ownerKind: 'board', ownerId: String(b['id']), threadId: ws });
    }
  }
  const seenThreads = new Set<string>();
  const existingGoals = db
    .prepare('SELECT id, workspace_thread_id FROM goals WHERE workspace_thread_id IS NOT NULL')
    .all() as Array<{ id: string; workspace_thread_id: string }>;
  const existingBoards = db
    .prepare('SELECT id, workspace_thread_id FROM boards WHERE workspace_thread_id IS NOT NULL')
    .all() as Array<{ id: string; workspace_thread_id: string }>;
  for (const binding of bindings) {
    if (seenThreads.has(binding.threadId)) {
      throw new AiloraError(
        'ERR_CONFLICT',
        `Backup binds workspace thread "${binding.threadId}" to more than one owner`,
        { details: { conflict: 'shared_workspace_thread', thread_id: binding.threadId } },
      );
    }
    seenThreads.add(binding.threadId);
    if (threadKinds.get(binding.threadId) !== 'workspace') {
      throw new AiloraError(
        'ERR_CONFLICT',
        `Backup ${binding.ownerKind} "${binding.ownerId}" references a missing workspace thread`,
        {
          details: {
            conflict: 'missing_workspace_thread',
            owner_kind: binding.ownerKind,
            owner_id: binding.ownerId,
            workspace_thread_id: binding.threadId,
          },
        },
      );
    }
    for (const existing of existingGoals) {
      if (existing.workspace_thread_id === binding.threadId && !restoredGoalIds.has(existing.id)) {
        throw new AiloraError(
          'ERR_CONFLICT',
          'Backup workspace thread is currently bound to another Goal',
          { details: { conflict: 'workspace_thread_owned', thread_id: binding.threadId } },
        );
      }
    }
    for (const existing of existingBoards) {
      if (existing.workspace_thread_id === binding.threadId && !restoredBoardIds.has(existing.id)) {
        throw new AiloraError(
          'ERR_CONFLICT',
          'Backup workspace thread is currently bound to another App',
          { details: { conflict: 'workspace_thread_owned', thread_id: binding.threadId } },
        );
      }
    }
  }
}

export function validateRestoredGoalCasAndAppKv(params: {
  readonly db: DatabaseSync;
  readonly scopeSet: ReadonlySet<BackupScope>;
  readonly goals: readonly Record<string, unknown>[];
  readonly boards: readonly Record<string, unknown>[];
  readonly restoredGoalWorkspaces: readonly Record<string, unknown>[];
  readonly restoredGoalRevisions: readonly Record<string, unknown>[];
  readonly restoredGoalFiles: readonly Record<string, unknown>[];
  readonly restoredGoalReadmes: readonly Record<string, unknown>[];
  readonly restoredGoalAppKv: readonly Record<string, unknown>[];
  readonly restoredBoardAppKv: readonly Record<string, unknown>[];
  readonly binaryFiles: ReadonlyMap<string, Buffer>;
}): Set<string> {
  const {
    db,
    scopeSet,
    goals,
    boards,
    restoredGoalWorkspaces,
    restoredGoalRevisions,
    restoredGoalFiles,
    restoredGoalReadmes,
    restoredGoalAppKv,
    restoredBoardAppKv,
    binaryFiles,
  } = params;
  const allowedWorkspaceBlobPaths = new Set<string>();

  const goalExistsSomewhere = (goalId: string): boolean =>
    goals.some((g) => String(g['id'] ?? '') === goalId) ||
    Boolean(db.prepare('SELECT 1 FROM goals WHERE id = ?').get(goalId));
  const boardExistsSomewhere = (boardId: string): boolean =>
    boards.some((b) => String(b['id'] ?? '') === boardId) ||
    Boolean(db.prepare('SELECT 1 FROM boards WHERE id = ?').get(boardId));
  const revisionKeys = new Set<string>();
  const manifestFilesByRevision = new Map<
    string,
    Map<string, { readonly sha256: string; readonly bytes: number }>
  >();

  for (const rev of restoredGoalRevisions) {
    const goalId = validateBackupOwnerId('Goal revision', rev['goal_id']);
    const revNum = Number(rev['rev']);
    if (!goalId || !Number.isInteger(revNum) || revNum < 1) {
      throw new AiloraError('ERR_VALIDATION', 'Backup contains an invalid Goal revision');
    }
    if (!goalExistsSomewhere(goalId)) {
      throw new AiloraError(
        'ERR_VALIDATION',
        `Backup Goal revision references missing Goal "${goalId}"`,
      );
    }
    const key = `${goalId}:${revNum}`;
    if (revisionKeys.has(key)) {
      throw new AiloraError('ERR_VALIDATION', `Backup contains duplicate Goal revision ${key}`);
    }
    revisionKeys.add(key);
    const manifestJson = String(rev['manifest_json'] ?? '');
    let manifestValue: unknown;
    try {
      manifestValue = JSON.parse(manifestJson);
    } catch {
      throw new AiloraError('ERR_VALIDATION', `Backup Goal revision ${key} has invalid manifest`);
    }
    if (
      !manifestValue ||
      typeof manifestValue !== 'object' ||
      Array.isArray(manifestValue) ||
      (manifestValue as Record<string, unknown>)['version'] !== 1 ||
      !Array.isArray((manifestValue as Record<string, unknown>)['files'])
    ) {
      throw new AiloraError(
        'ERR_VALIDATION',
        `Backup Goal revision ${key} manifest must be version 1 with a files array`,
      );
    }
    const manifestFiles = new Map<string, { readonly sha256: string; readonly bytes: number }>();
    for (const rawEntry of (manifestValue as { files: unknown[] }).files) {
      if (!rawEntry || typeof rawEntry !== 'object' || Array.isArray(rawEntry)) {
        throw new AiloraError(
          'ERR_VALIDATION',
          `Backup Goal revision ${key} manifest has an invalid file entry`,
        );
      }
      const entry = rawEntry as Record<string, unknown>;
      let path = '';
      try {
        path = validateGoalWorkspacePath(String(entry['path'] ?? ''));
      } catch {
        throw new AiloraError(
          'ERR_VALIDATION',
          `Backup Goal revision ${key} manifest path is not canonical`,
        );
      }
      const sha256 = String(entry['sha256'] ?? '');
      const bytes = Number(entry['bytes']);
      if (!/^[0-9a-f]{64}$/.test(sha256) || !Number.isInteger(bytes) || bytes < 0) {
        throw new AiloraError(
          'ERR_VALIDATION',
          `Backup Goal revision ${key} manifest file "${path}" has invalid sha256/bytes`,
        );
      }
      if (manifestFiles.has(path)) {
        throw new AiloraError(
          'ERR_VALIDATION',
          `Backup Goal revision ${key} manifest has duplicate file "${path}"`,
        );
      }
      manifestFiles.set(path, { sha256, bytes });
    }
    manifestFilesByRevision.set(key, manifestFiles);
  }

  for (const rev of restoredGoalRevisions) {
    const parentRaw = rev['parent_rev'];
    if (parentRaw !== null && parentRaw !== undefined) {
      const goalId = String(rev['goal_id']);
      const revNum = Number(rev['rev']);
      const parent = Number(parentRaw);
      if (
        !Number.isInteger(parent) ||
        parent < 1 ||
        parent >= revNum ||
        !revisionKeys.has(`${goalId}:${parent}`)
      ) {
        throw new AiloraError(
          'ERR_VALIDATION',
          `Backup Goal revision "${goalId}:${revNum}" has an invalid parent revision`,
        );
      }
    }
  }

  for (const ws of restoredGoalWorkspaces) {
    const goalId = validateBackupOwnerId('goal workspace', ws['goal_id']);
    const headRev = Number(ws['head_rev']);
    if (!goalId || !Number.isInteger(headRev) || headRev < 0) {
      throw new AiloraError('ERR_VALIDATION', 'Backup contains an invalid goal workspace');
    }
    if (!goalExistsSomewhere(goalId)) {
      throw new AiloraError(
        'ERR_VALIDATION',
        `Backup goal workspace references missing Goal "${goalId}"`,
      );
    }
    if (headRev > 0 && !revisionKeys.has(`${goalId}:${headRev}`)) {
      throw new AiloraError(
        'ERR_VALIDATION',
        `Backup goal workspace head_rev ${headRev} references a missing revision`,
      );
    }
  }

  const actualFilesByRevision = new Map<
    string,
    Map<string, { readonly sha256: string; readonly bytes: number }>
  >();
  for (const file of restoredGoalFiles) {
    const goalId = validateBackupOwnerId('Goal file', file['goal_id']);
    const revNum = Number(file['rev']);
    let path = '';
    try {
      path = validateGoalWorkspacePath(String(file['path'] ?? ''));
    } catch {
      throw new AiloraError('ERR_VALIDATION', 'Backup Goal file path is not canonical');
    }
    const fileRevisionKey = `${goalId}:${revNum}`;
    if (!revisionKeys.has(fileRevisionKey)) {
      throw new AiloraError(
        'ERR_VALIDATION',
        `Backup Goal file "${path}" references a missing revision`,
      );
    }
    const sha = String(file['blob_sha256'] ?? '');
    const bytes = Number(file['bytes']);
    if (!/^[0-9a-f]{64}$/.test(sha) || !Number.isInteger(bytes) || bytes < 0) {
      throw new AiloraError('ERR_VALIDATION', 'Backup Goal file has invalid blob metadata');
    }
    const actualForRev = actualFilesByRevision.get(fileRevisionKey) ?? new Map();
    if (actualForRev.has(path)) {
      throw new AiloraError(
        'ERR_VALIDATION',
        `Backup contains duplicate Goal file "${path}" at ${fileRevisionKey}`,
      );
    }
    actualForRev.set(path, { sha256: sha, bytes });
    actualFilesByRevision.set(fileRevisionKey, actualForRev);
    const blobPath = `data/goals/${goalId}/blobs/${sha}`;
    const blob = binaryFiles.get(blobPath);
    if (!blob) {
      throw new AiloraError(
        'ERR_VALIDATION',
        `Backup is missing Goal workspace blob "${blobPath}"`,
      );
    }
    const digest = createHash('sha256').update(blob).digest('hex');
    if (blob.byteLength !== bytes || digest !== sha) {
      throw new AiloraError(
        'ERR_VALIDATION',
        `Backup Goal workspace blob "${blobPath}" failed checksum/size validation`,
      );
    }
    allowedWorkspaceBlobPaths.add(blobPath);
  }

  for (const key of revisionKeys) {
    const manifestFiles = manifestFilesByRevision.get(key) ?? new Map();
    const actualFiles = actualFilesByRevision.get(key) ?? new Map();
    if (manifestFiles.size !== actualFiles.size) {
      throw new AiloraError(
        'ERR_VALIDATION',
        `Backup Goal revision ${key} manifest does not match goal_files`,
      );
    }
    for (const [path, manifestEntry] of manifestFiles) {
      const actualEntry = actualFiles.get(path);
      if (
        !actualEntry ||
        actualEntry.sha256 !== manifestEntry.sha256 ||
        actualEntry.bytes !== manifestEntry.bytes
      ) {
        throw new AiloraError(
          'ERR_VALIDATION',
          `Backup Goal revision ${key} manifest file "${path}" does not match goal_files`,
        );
      }
    }
  }

  const validateAppKvRows = (
    rows: readonly Record<string, unknown>[],
    expectedKind: 'goal' | 'board',
  ): void => {
    for (const row of rows) {
      if (String(row['owner_kind'] ?? '') !== expectedKind) {
        throw new AiloraError(
          'ERR_VALIDATION',
          `Backup app_kv row for ${expectedKind} scope has invalid owner_kind`,
        );
      }
      const ownerId = validateBackupOwnerId(
        expectedKind === 'goal' ? 'Goal app_kv' : 'App app_kv',
        row['owner_id'],
      );
      if (
        expectedKind === 'goal' ? !goalExistsSomewhere(ownerId) : !boardExistsSomewhere(ownerId)
      ) {
        throw new AiloraError(
          'ERR_VALIDATION',
          `Backup app_kv row references missing ${expectedKind} "${ownerId}"`,
        );
      }
      const key = String(row['key'] ?? '');
      if (key.length < 1 || key.length > 128 || key.includes('\0')) {
        throw new AiloraError('ERR_VALIDATION', 'Backup app_kv key is invalid');
      }
      const dataClass = String(row['data_class'] ?? 'user_data');
      if (
        dataClass !== 'user_data' &&
        dataClass !== 'telemetry_snapshot' &&
        dataClass !== 'cache'
      ) {
        throw new AiloraError('ERR_VALIDATION', 'Backup app_kv data_class is invalid');
      }
      const bytes = Number(row['bytes']);
      const version = Number(row['version']);
      if (!Number.isInteger(bytes) || bytes < 0 || !Number.isInteger(version) || version < 1) {
        throw new AiloraError('ERR_VALIDATION', 'Backup app_kv metadata is invalid');
      }
      const valueJson = String(row['value_json'] ?? '');
      const pointer = parseAppKvSpillPointer(valueJson);
      if (pointer) {
        if (bytes !== pointer.bytes) {
          throw new AiloraError(
            'ERR_VALIDATION',
            'Backup app_kv spill row byte count does not match its pointer',
          );
        }
        if (valueJson !== makeAppKvSpillPointer(pointer.sha256, pointer.bytes)) {
          throw new AiloraError(
            'ERR_VALIDATION',
            'Backup app_kv spill pointer is not canonical JSON',
          );
        }
        const blobPath = `data/workspaces/${expectedKind}/${ownerId}/blobs/${pointer.sha256}`;
        const blob = binaryFiles.get(blobPath);
        if (!blob) {
          throw new AiloraError(
            'ERR_VALIDATION',
            `Backup is missing app_kv spill blob "${blobPath}"`,
          );
        }
        const digest = createHash('sha256').update(blob).digest('hex');
        if (blob.byteLength !== pointer.bytes || digest !== pointer.sha256) {
          throw new AiloraError(
            'ERR_VALIDATION',
            `Backup app_kv spill blob "${blobPath}" failed checksum/size validation`,
          );
        }
        if (!parseJsonPreservingOverflow(blob.toString('utf8')).ok) {
          throw new AiloraError(
            'ERR_VALIDATION',
            `Backup app_kv spill blob "${blobPath}" is not valid JSON`,
          );
        }
        allowedWorkspaceBlobPaths.add(blobPath);
      } else {
        const pointerShape = parseAppKvSpillPointerShape(valueJson);
        if (pointerShape && pointerShape.bytes > APP_KV_SPILL_THRESHOLD_BYTES) {
          throw new AiloraError(
            'ERR_VALIDATION',
            'Backup app_kv spill pointer is not canonical JSON',
          );
        }
        if (!parseJsonPreservingOverflow(valueJson).ok) {
          throw new AiloraError('ERR_VALIDATION', 'Backup app_kv value_json is invalid JSON');
        }
        const actualBytes = Buffer.byteLength(valueJson, 'utf8');
        if (bytes !== actualBytes) {
          throw new AiloraError(
            'ERR_VALIDATION',
            'Backup app_kv row byte count does not match its value_json',
          );
        }
        if (actualBytes > APP_KV_SPILL_THRESHOLD_BYTES) {
          throw new AiloraError(
            'ERR_VALIDATION',
            'Backup app_kv value above the spill threshold is not a spill pointer',
          );
        }
      }
    }
  };
  validateAppKvRows(restoredGoalAppKv, 'goal');
  validateAppKvRows(restoredBoardAppKv, 'board');

  const restoredGoalIds = new Set(goals.map((goal) => String(goal['id'] ?? '')));
  const readmeGoalIds = new Set<string>();
  for (const row of restoredGoalReadmes) {
    const parsed = assertGoalWorkspaceReadmeRecord(row);
    if (readmeGoalIds.has(parsed.goal_id)) {
      throw new AiloraError('ERR_VALIDATION', 'Backup contains duplicate Goal README rows');
    }
    readmeGoalIds.add(parsed.goal_id);
    if (!restoredGoalIds.has(parsed.goal_id)) {
      throw new AiloraError(
        'ERR_VALIDATION',
        `Backup Goal README references missing Goal "${parsed.goal_id}"`,
      );
    }
    if (!(parsed.path === 'AILORA_README.md') || parsed.bytes > GOAL_WORKSPACE_README_MAX_BYTES) {
      throw new AiloraError('ERR_VALIDATION', 'Backup Goal README metadata is invalid');
    }
  }

  for (const storagePath of binaryFiles.keys()) {
    if (storagePath.startsWith('data/goals/') && scopeSet.has('memories')) {
      if (!allowedWorkspaceBlobPaths.has(storagePath)) {
        throw new AiloraError(
          'ERR_VALIDATION',
          `Backup contains an unreferenced Goal workspace blob "${storagePath}"`,
        );
      }
    }
    if (storagePath.startsWith('data/workspaces/goal/') && scopeSet.has('memories')) {
      if (!allowedWorkspaceBlobPaths.has(storagePath)) {
        throw new AiloraError(
          'ERR_VALIDATION',
          `Backup contains an unreferenced Goal workspace blob "${storagePath}"`,
        );
      }
    }
    if (storagePath.startsWith('data/workspaces/board/') && scopeSet.has('boards_apps')) {
      if (!allowedWorkspaceBlobPaths.has(storagePath)) {
        throw new AiloraError(
          'ERR_VALIDATION',
          `Backup contains an unreferenced App workspace blob "${storagePath}"`,
        );
      }
    }
  }

  return allowedWorkspaceBlobPaths;
}

export function prepareBoardConfigsAndLegacyState(
  db: DatabaseSync,
  boards: readonly Record<string, unknown>[],
  boardsHasAppKv: boolean,
  nowIso: string,
): {
  readonly preparedBoardConfigJson: Map<string, string>;
  readonly legacyBoardStateRows: Array<Record<string, unknown>>;
  readonly legacyGeneratedBlobs: Map<string, Buffer>;
  readonly legacyStateKeysSkipped: number;
} {
  // Pre-Phase-4 backups have no app_kv table in their boards_apps scope and keep App state
  // inside boards.config_json.state. Normalize that legacy state into user_data app_kv rows
  // when the target has no newer user_data for the same App; legacy spill blobs are generated
  // from the normalized JSON so large state values keep the same >128 KiB CAS contract.
  const preparedBoardConfigJson = new Map<string, string>();
  const legacyBoardStateRows: Array<Record<string, unknown>> = [];
  const legacyGeneratedBlobs = new Map<string, Buffer>();
  let legacyStateKeysSkipped = 0;

  for (const b of boards) {
    const boardId = String(b['id'] ?? '');
    const parsedCfg = parseJsonPreservingOverflow(String(b['config_json'] ?? '{}'));
    let cfgObj: Record<string, unknown> = {};
    if (
      parsedCfg.ok &&
      parsedCfg.value &&
      typeof parsedCfg.value === 'object' &&
      !Array.isArray(parsedCfg.value)
    ) {
      cfgObj = parsedCfg.value as Record<string, unknown>;
    }
    // Keep the frozen `state` archive intact (matching migration 0040's read-only rollback
    // archive); only strip pre-0029 dead fields that the live schema no longer understands.
    const rawLegacyState = cfgObj['state'];
    delete cfgObj['data_bindings'];
    delete cfgObj['allowed_actions'];
    if ('app_icon' in cfgObj) {
      const parsedIcon = AppIconSpecSchema.safeParse(cfgObj['app_icon']);
      if (parsedIcon.success) cfgObj['app_icon'] = parsedIcon.data;
      else delete cfgObj['app_icon'];
    }
    preparedBoardConfigJson.set(
      boardId,
      parsedCfg.ok ? stringifyJsonPreservingOverflow(cfgObj) : '{}',
    );
    if (
      boardsHasAppKv ||
      !rawLegacyState ||
      typeof rawLegacyState !== 'object' ||
      Array.isArray(rawLegacyState)
    ) {
      continue;
    }
    const existingUserData = db
      .prepare(
        "SELECT 1 FROM app_kv WHERE owner_kind = 'board' AND owner_id = ? AND data_class = 'user_data' LIMIT 1",
      )
      .get(boardId);
    if (existingUserData) continue;
    const existingKeyStmt = db.prepare(
      "SELECT 1 FROM app_kv WHERE owner_kind = 'board' AND owner_id = ? AND key = ? LIMIT 1",
    );
    for (const [key, value] of Object.entries(rawLegacyState as Record<string, unknown>)) {
      if (value === undefined) continue;
      if (key.length < 1 || key.length > 128 || key.includes('\0')) {
        // Mirror migration 0040: invalid legacy keys remain only in the frozen archive.
        legacyStateKeysSkipped += 1;
        continue;
      }
      if (existingKeyStmt.get(boardId, key)) {
        // Never overwrite any newer app_kv row (including telemetry_snapshot/cache rows).
        continue;
      }
      let valueJson: string;
      try {
        valueJson = stringifyJsonPreservingOverflow(value);
      } catch {
        throw new AiloraError(
          'ERR_VALIDATION',
          `Backup legacy App "${boardId}" state value for "${key}" is invalid JSON`,
        );
      }
      const bytes = Buffer.byteLength(valueJson, 'utf8');
      let storedValueJson = valueJson;
      if (bytes > APP_KV_SPILL_THRESHOLD_BYTES) {
        const sha = createHash('sha256').update(valueJson, 'utf8').digest('hex');
        const blobRel = workspaceBlobRelPath('board', boardId, sha);
        legacyGeneratedBlobs.set(blobRel, Buffer.from(valueJson, 'utf8'));
        storedValueJson = makeAppKvSpillPointer(sha, bytes);
      }
      legacyBoardStateRows.push({
        owner_kind: 'board',
        owner_id: boardId,
        key,
        value_json: storedValueJson,
        data_class: 'user_data',
        bytes,
        version: 1,
        updated_at: String(b['updated_at'] ?? nowIso),
      });
    }
  }

  return {
    preparedBoardConfigJson,
    legacyBoardStateRows,
    legacyGeneratedBlobs,
    legacyStateKeysSkipped,
  };
}

import type { DatabaseSync } from 'node:sqlite';
import { assertGoalWorkspaceReadmeRecord, refreshGoalWorkspaceReadme } from '../../db/index.js';
import { RoutineConfigSchema } from '../../orchestrator/index.js';
import type { RestorePreflightPlan, ThreadResolver } from './types.js';

export function restoreBoardsTx(db: DatabaseSync, plan: RestorePreflightPlan): void {
  const { boards, preparedBoardConfigJson, nowIso } = plan;

  for (const b of boards) {
    const boardId = String(b['id']);
    const restoredConfigJson = preparedBoardConfigJson.get(boardId) ?? '{}';
    const hasWorkspaceKey = Object.prototype.hasOwnProperty.call(b, 'workspace_thread_id');
    let boardWorkspaceThreadId: string | null = null;
    if (hasWorkspaceKey) {
      boardWorkspaceThreadId =
        typeof b['workspace_thread_id'] === 'string' ? b['workspace_thread_id'] : null;
    } else {
      const existingBoard = db
        .prepare('SELECT workspace_thread_id FROM boards WHERE id = ?')
        .get(boardId) as { workspace_thread_id: string | null } | undefined;
      boardWorkspaceThreadId = existingBoard?.workspace_thread_id ?? null;
    }
    db.prepare(
      `INSERT INTO boards (
       id, slug, title, icon, kind, pinned_to_rail, sort_order, entry_library_item_id,
       config_json, archived_to_home_at, created_at, updated_at, workspace_thread_id
     )
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT(id) DO UPDATE SET
       title = excluded.title,
       pinned_to_rail = excluded.pinned_to_rail,
       config_json = excluded.config_json,
       workspace_thread_id = excluded.workspace_thread_id,
       updated_at = excluded.updated_at`,
    ).run(
      boardId,
      String(b['slug']),
      String(b['title']),
      String(b['icon'] ?? 'layout-grid'),
      'html_app',
      Number(b['pinned_to_rail'] ?? 1),
      Number(b['sort_order'] ?? 0),
      null,
      restoredConfigJson,
      (b['archived_to_home_at'] as string | null) ?? null,
      String(b['created_at'] ?? nowIso),
      String(b['updated_at'] ?? nowIso),
      boardWorkspaceThreadId,
    );
  }
}

export function restoreGoalsAndCasTx(
  db: DatabaseSync,
  plan: RestorePreflightPlan,
  resolveRestoredThreadId: ThreadResolver['resolveRestoredThreadId'],
): void {
  const {
    goals,
    memoriesHasGoalCas,
    restoredGoalWorkspaces,
    restoredGoalRevisions,
    restoredGoalFiles,
    nowIso,
  } = plan;

  for (const g of goals) {
    const goalId = String(g['id']);
    const hasWorkspaceKey = Object.prototype.hasOwnProperty.call(g, 'workspace_thread_id');
    let goalWorkspaceThreadId: string | null = null;
    if (hasWorkspaceKey) {
      goalWorkspaceThreadId =
        typeof g['workspace_thread_id'] === 'string' ? g['workspace_thread_id'] : null;
    } else {
      const existingGoal = db
        .prepare('SELECT workspace_thread_id FROM goals WHERE id = ?')
        .get(goalId) as { workspace_thread_id: string | null } | undefined;
      goalWorkspaceThreadId = existingGoal?.workspace_thread_id ?? null;
    }
    db.prepare(
      `INSERT INTO goals (
       id, kind, parent_id, title, subtitle, notes_md, status, thread_id,
       created_at, updated_at, workspace_thread_id
     )
     VALUES (?, ?, NULL, ?, ?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT(id) DO UPDATE SET
       kind = excluded.kind,
       title = excluded.title,
       subtitle = excluded.subtitle,
       notes_md = excluded.notes_md,
       status = excluded.status,
       thread_id = excluded.thread_id,
       workspace_thread_id = excluded.workspace_thread_id,
       updated_at = excluded.updated_at`,
    ).run(
      goalId,
      String(g['kind'] ?? 'goal'),
      String(g['title']),
      (g['subtitle'] as string | null) ?? null,
      (g['notes_md'] as string | null) ?? null,
      String(g['status'] ?? 'active'),
      resolveRestoredThreadId(g['thread_id']),
      String(g['created_at'] ?? nowIso),
      String(g['updated_at'] ?? nowIso),
      goalWorkspaceThreadId,
    );
  }

  if (memoriesHasGoalCas) {
    const restoredGoalIds = goals.map((g) => String(g['id']));
    const casGoalIds = new Set<string>(restoredGoalIds);
    for (const row of [...restoredGoalWorkspaces, ...restoredGoalRevisions, ...restoredGoalFiles]) {
      casGoalIds.add(String(row['goal_id']));
    }
    for (const goalId of casGoalIds) {
      db.prepare('DELETE FROM goal_workspaces WHERE goal_id = ?').run(goalId);
      db.prepare('DELETE FROM goal_workspace_revisions WHERE goal_id = ?').run(goalId);
    }
    const sortedRevisions = [...restoredGoalRevisions].sort((a, b) => {
      const ga = String(a['goal_id']);
      const gb = String(b['goal_id']);
      if (ga !== gb) return ga.localeCompare(gb);
      return Number(a['rev']) - Number(b['rev']);
    });
    for (const rev of sortedRevisions) {
      db.prepare(
        `INSERT INTO goal_workspace_revisions
         (goal_id, rev, parent_rev, manifest_json, message_md, created_by_run_id, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?)`,
      ).run(
        String(rev['goal_id']),
        Number(rev['rev']),
        rev['parent_rev'] === null || rev['parent_rev'] === undefined
          ? null
          : Number(rev['parent_rev']),
        String(rev['manifest_json']),
        (rev['message_md'] as string | null) ?? null,
        (rev['created_by_run_id'] as string | null) ?? null,
        String(rev['created_at'] ?? nowIso),
      );
    }
    for (const file of restoredGoalFiles) {
      db.prepare(
        `INSERT INTO goal_files (goal_id, rev, path, blob_sha256, bytes, created_at)
       VALUES (?, ?, ?, ?, ?, ?)`,
      ).run(
        String(file['goal_id']),
        Number(file['rev']),
        String(file['path']),
        String(file['blob_sha256']),
        Number(file['bytes']),
        String(file['created_at'] ?? nowIso),
      );
    }
    for (const ws of restoredGoalWorkspaces) {
      db.prepare(
        `INSERT INTO goal_workspaces (goal_id, head_rev, updated_at) VALUES (?, ?, ?)`,
      ).run(String(ws['goal_id']), Number(ws['head_rev']), String(ws['updated_at'] ?? nowIso));
    }
  }
}

export function restoreAppKvTx(db: DatabaseSync, plan: RestorePreflightPlan): void {
  const {
    goals,
    boards,
    memoriesHasAppKv,
    boardsHasAppKv,
    restoredGoalAppKv,
    restoredBoardAppKv,
    legacyBoardStateRows,
    nowIso,
  } = plan;

  if (!memoriesHasAppKv && !boardsHasAppKv && legacyBoardStateRows.length === 0) return;

  if (memoriesHasAppKv) {
    for (const g of goals) {
      db.prepare("DELETE FROM app_kv WHERE owner_kind = 'goal' AND owner_id = ?").run(
        String(g['id']),
      );
    }
  }
  if (boardsHasAppKv) {
    for (const b of boards) {
      db.prepare("DELETE FROM app_kv WHERE owner_kind = 'board' AND owner_id = ?").run(
        String(b['id']),
      );
    }
  }
  const upsertAppKv = db.prepare(
    `INSERT INTO app_kv
     (owner_kind, owner_id, key, value_json, data_class, bytes, version, updated_at)
   VALUES (?, ?, ?, ?, ?, ?, ?, ?)
   ON CONFLICT(owner_kind, owner_id, key) DO UPDATE SET
     value_json = excluded.value_json,
     data_class = excluded.data_class,
     bytes = excluded.bytes,
     version = excluded.version,
     updated_at = excluded.updated_at`,
  );
  for (const row of [...restoredGoalAppKv, ...restoredBoardAppKv]) {
    upsertAppKv.run(
      String(row['owner_kind']),
      String(row['owner_id']),
      String(row['key']),
      String(row['value_json']),
      String(row['data_class'] ?? 'user_data'),
      Number(row['bytes']),
      Number(row['version']),
      String(row['updated_at'] ?? nowIso),
    );
  }
  const insertLegacyAppKv = db.prepare(
    `INSERT INTO app_kv
     (owner_kind, owner_id, key, value_json, data_class, bytes, version, updated_at)
   VALUES (?, ?, ?, ?, ?, ?, ?, ?)
   ON CONFLICT(owner_kind, owner_id, key) DO NOTHING`,
  );
  for (const row of legacyBoardStateRows) {
    insertLegacyAppKv.run(
      String(row['owner_kind']),
      String(row['owner_id']),
      String(row['key']),
      String(row['value_json']),
      String(row['data_class'] ?? 'user_data'),
      Number(row['bytes']),
      Number(row['version']),
      String(row['updated_at'] ?? nowIso),
    );
  }
}

export function restoreClaimsAndIdentityDocsTx(db: DatabaseSync, plan: RestorePreflightPlan): void {
  const { claims, identityDocs, nowIso } = plan;

  for (const c of claims) {
    const claimId = String(c['id']);
    const topic = String(c['topic'] ?? 'fact');
    const text = String(c['text'] ?? '');
    const status = String(c['status'] ?? 'active');
    if (!text.trim()) continue;
    db.prepare(
      `INSERT INTO claims (
       id, topic, tier, text, salience, sensitivity,
       source_message_id, source_quote, source_uri, supersedes_claim_id,
       version, status, valid_at, invalid_at, last_accessed_at, created_at, updated_at
     ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, ?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT(id) DO UPDATE SET
       text = excluded.text, tier = excluded.tier, status = excluded.status, updated_at = excluded.updated_at`,
    ).run(
      claimId,
      topic,
      String(c['tier'] ?? 'archival'),
      text,
      Number(c['salience'] ?? 0.5),
      String(c['sensitivity'] ?? 'normal'),
      (c['source_message_id'] as string | null) ?? null,
      String(c['source_quote'] ?? text),
      (c['source_uri'] as string | null) ?? null,
      Number(c['version'] ?? 1),
      status,
      String(c['valid_at'] ?? nowIso),
      (c['invalid_at'] as string | null) ?? null,
      String(c['last_accessed_at'] ?? nowIso),
      String(c['created_at'] ?? nowIso),
      String(c['updated_at'] ?? nowIso),
    );
  }

  for (const doc of identityDocs) {
    db.prepare(
      `INSERT INTO identity_docs (doc_key, content_md, sha256, version, last_edited_by, updated_at)
     VALUES (?, ?, ?, ?, ?, ?)
     ON CONFLICT(doc_key) DO UPDATE SET content_md = excluded.content_md, sha256 = excluded.sha256, version = excluded.version, updated_at = excluded.updated_at`,
    ).run(
      String(doc['doc_key']),
      String(doc['content_md']),
      String(doc['sha256']),
      Number(doc['version'] ?? 1),
      String(doc['last_edited_by'] ?? 'user'),
      String(doc['updated_at'] ?? nowIso),
    );
  }
}

export function restoreRoutinesTx(
  db: DatabaseSync,
  plan: RestorePreflightPlan,
  threadResolver: ThreadResolver,
): void {
  const { goals, routines, nowIso } = plan;
  const { threadExists, resolveRestoredThreadId } = threadResolver;

  const legacyGoalByRoutine = new Map<
    string,
    { readonly goalId: string; readonly threadId: string }
  >();
  for (const g of goals) {
    const routinePointer = typeof g['routine_id'] === 'string' ? g['routine_id'] : null;
    if (!routinePointer || legacyGoalByRoutine.has(routinePointer)) continue;
    legacyGoalByRoutine.set(routinePointer, {
      goalId: String(g['id']),
      threadId: resolveRestoredThreadId(g['thread_id']),
    });
  }

  for (const r of routines) {
    const rawConfigJson = String(r['config_json'] ?? '{}');
    let configObj: Record<string, unknown> | null = null;
    try {
      const parsed = JSON.parse(rawConfigJson) as unknown;
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        configObj = parsed as Record<string, unknown>;
      }
    } catch {
      configObj = null;
    }
    // Normalize legacy/tampered snapshots to the strict RoutineConfigSchema contract so the
    // scheduler never picks up unknown fields or invalid bounds from a restored row.
    const parsedConfig = configObj ? RoutineConfigSchema.safeParse(configObj) : null;
    let normalizedConfig = parsedConfig?.success
      ? parsedConfig.data
      : RoutineConfigSchema.parse({});
    if (configObj && !parsedConfig?.success) {
      const candidate: Record<string, unknown> = {};
      for (const key of [
        'intent',
        'kind',
        'permission_mode',
        'worker_adapter',
        'one_shot',
        'target_thread_id',
        'remind_at',
        'time_zone',
        'max_rounds',
        'max_cost_usd',
        'timeout_ms',
        'credential_scope',
      ] as const) {
        if (key in configObj) candidate[key] = configObj[key];
      }
      const salvaged = RoutineConfigSchema.safeParse(candidate);
      if (salvaged.success) normalizedConfig = salvaged.data;
    }
    const configTargetThreadId =
      typeof normalizedConfig.target_thread_id === 'string'
        ? normalizedConfig.target_thread_id.trim()
        : '';
    const resolvedThreadId =
      configTargetThreadId && threadExists(configTargetThreadId)
        ? configTargetThreadId
        : resolveRestoredThreadId(r['thread_id']);
    const routineId = String(r['id']);
    const legacyGoalPointer = legacyGoalByRoutine.get(routineId);
    const rawGoalId =
      typeof r['goal_id'] === 'string'
        ? r['goal_id']
        : configObj && typeof configObj['goal_id'] === 'string'
          ? configObj['goal_id']
          : legacyGoalPointer && legacyGoalPointer.threadId === resolvedThreadId
            ? legacyGoalPointer.goalId
            : null;
    const candidateGoal = rawGoalId
      ? (db.prepare('SELECT id, thread_id, status FROM goals WHERE id = ?').get(rawGoalId) as
          { id: string; thread_id: string; status: string } | undefined)
      : undefined;
    const goalId =
      candidateGoal && candidateGoal.thread_id === resolvedThreadId ? candidateGoal.id : null;
    // Lifecycle-closed state is only meaningful while the canonical goal snapshot actually
    // restored as closed. Without it the routine would be hidden yet impossible to re-enable.
    const lifecyclePaused =
      r['paused_by'] === 'goal_lifecycle' &&
      goalId !== null &&
      candidateGoal !== undefined &&
      candidateGoal.status !== 'active';
    const pausedBy = lifecyclePaused ? 'goal_lifecycle' : null;
    const resumeEnabledRaw = r['resume_enabled'];
    const resumeEnabled =
      lifecyclePaused && (resumeEnabledRaw === 0 || resumeEnabledRaw === 1)
        ? resumeEnabledRaw
        : null;
    const finalConfig: Record<string, unknown> = { ...normalizedConfig };
    if (configTargetThreadId || (configObj && 'target_thread_id' in configObj)) {
      finalConfig['target_thread_id'] = resolvedThreadId;
    }
    delete finalConfig['goal_id'];
    const restoredConfig = RoutineConfigSchema.parse(finalConfig);
    const normalizedConfigJson = JSON.stringify(restoredConfig);
    const rawSopId = typeof r['sop_id'] === 'string' ? r['sop_id'] : null;
    const normalizedSopId =
      rawSopId === 'sop.agent.task'
        ? null
        : rawSopId === null
          ? restoredConfig.kind === 'agent'
            ? null
            : 'sop.digest.daily'
          : rawSopId;
    const restoredSourceText = typeof r['source_text'] === 'string' ? r['source_text'] : null;
    let restoredSourceMessageId =
      typeof r['source_message_id'] === 'string' ? r['source_message_id'] : null;
    if (restoredSourceMessageId) {
      const sourceMessage = db
        .prepare('SELECT thread_id FROM messages WHERE id = ?')
        .get(restoredSourceMessageId) as { thread_id: string } | undefined;
      if (!sourceMessage || sourceMessage.thread_id !== resolvedThreadId) {
        restoredSourceMessageId = null;
      }
    }
    db.prepare(
      `INSERT INTO routines (
       id, title, cron_expr, sop_id, config_json, misfire_policy, enabled,
       next_run_at, thread_id, goal_id, paused_by, resume_enabled,
       source_text, source_message_id, created_at
     )
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT(id) DO NOTHING`,
    ).run(
      routineId,
      String(r['title'] ?? 'Restored Routine'),
      String(r['cron_expr'] ?? '0 8 * * *'),
      normalizedSopId,
      normalizedConfigJson,
      String(r['misfire_policy'] ?? 'run_once'),
      Number(r['enabled'] ?? 1),
      String(r['next_run_at'] ?? nowIso),
      resolvedThreadId,
      goalId,
      pausedBy,
      resumeEnabled,
      restoredSourceText,
      restoredSourceMessageId,
      String(r['created_at'] ?? nowIso),
    );
  }
}

export function restoreGoalParentLinksTx(
  db: DatabaseSync,
  goals: readonly Record<string, unknown>[],
): void {
  // Restore subgoal parent links in a second pass so snapshot order never matters. Applied
  // links overwrite any stale parent on an existing Goal row; invalid/cross-thread parents
  // fall back to a top-level Goal instead of flattening valid trees or creating cycles.
  const restoredParents = new Map<string, string | null>();
  for (const g of goals) {
    const goalId = String(g['id']);
    const parentId =
      typeof g['parent_id'] === 'string' && g['parent_id'].length > 0 && g['parent_id'] !== goalId
        ? g['parent_id']
        : null;
    let resolvedParent: string | null = null;
    if (parentId) {
      const parent = db.prepare('SELECT id, thread_id FROM goals WHERE id = ?').get(parentId) as
        { id: string; thread_id: string } | undefined;
      const child = db.prepare('SELECT thread_id FROM goals WHERE id = ?').get(goalId) as
        { thread_id: string } | undefined;
      if (parent && child && parent.thread_id === child.thread_id) resolvedParent = parentId;
    }
    restoredParents.set(goalId, resolvedParent);
  }
  for (const [goalId, parentId] of restoredParents) {
    db.prepare('UPDATE goals SET parent_id = ? WHERE id = ?').run(parentId, goalId);
  }
}

export function restoreGoalReadmesTx(db: DatabaseSync, plan: RestorePreflightPlan): void {
  const { scopeSet, goals, restoredGoalReadmes, nowIso } = plan;
  if (!scopeSet.has('memories')) return;

  const deleteReadme = db.prepare('DELETE FROM goal_workspace_readme WHERE goal_id = ?');
  for (const g of goals) deleteReadme.run(String(g['id']));
  const insertReadme = db.prepare(
    `INSERT INTO goal_workspace_readme
       (goal_id, path, rev, content_md, content_sha256, bytes, generated_at, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
  );
  for (const row of restoredGoalReadmes) {
    const parsed = assertGoalWorkspaceReadmeRecord(row);
    insertReadme.run(
      parsed.goal_id,
      parsed.path,
      parsed.rev,
      parsed.content_md,
      parsed.content_sha256,
      parsed.bytes,
      String(row['generated_at'] ?? nowIso),
      String(row['updated_at'] ?? nowIso),
    );
  }
  for (const g of goals) {
    const goalId = String(g['id']);
    refreshGoalWorkspaceReadme(db, goalId, nowIso);
  }
}

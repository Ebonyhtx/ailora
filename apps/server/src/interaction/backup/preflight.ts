import type { DatabaseSync } from 'node:sqlite';
import { parseRestoreBundle } from './parse-input.js';
import { validateRestoredLibraryFiles } from './preflight-library.js';
import {
  parseRestoredAutonomyGrants,
  parseRestoredEmailAccounts,
  validateRestoredModelConfig,
} from './preflight-settings.js';
import {
  prepareBoardConfigsAndLegacyState,
  validateRestoredGoalCasAndAppKv,
  validateRestoredWorkspaceBindings,
} from './preflight-workspace.js';
import type { RestoreBackupInput, RestoreBackupOptions, RestorePreflightPlan } from './types.js';

export async function buildRestorePreflightPlan(
  db: DatabaseSync,
  input: RestoreBackupInput,
  options: RestoreBackupOptions,
): Promise<RestorePreflightPlan> {
  const bundle = parseRestoreBundle(input);
  const scopeSet = new Set(bundle.scopes);

  const restoredModelConfig = await validateRestoredModelConfig(scopeSet, bundle.snapshot, options);

  const threads = scopeSet.has('conversations')
    ? (bundle.snapshot.conversations?.threads ?? [])
    : [];
  const messages = scopeSet.has('conversations')
    ? (bundle.snapshot.conversations?.messages ?? [])
    : [];
  const summaries = scopeSet.has('conversations')
    ? (bundle.snapshot.conversations?.thread_summaries ?? [])
    : [];
  const episodes = scopeSet.has('conversations')
    ? (bundle.snapshot.conversations?.thread_episodes ?? [])
    : [];
  const pinnedFacts = scopeSet.has('conversations')
    ? (bundle.snapshot.conversations?.thread_pinned_facts ?? [])
    : [];

  const { grants: restoredAutonomyGrants, runnerWorkspaceGrantsSkipped } =
    parseRestoredAutonomyGrants(scopeSet, bundle.snapshot);
  const restoredEmailAccounts = parseRestoredEmailAccounts(scopeSet, bundle.snapshot);

  const goals = scopeSet.has('memories') ? (bundle.snapshot.memories?.goals ?? []) : [];
  const claims = scopeSet.has('memories') ? (bundle.snapshot.memories?.claims ?? []) : [];
  const identityDocs = scopeSet.has('memories')
    ? (bundle.snapshot.memories?.identity_docs ?? [])
    : [];
  const libraryItems = scopeSet.has('library_files')
    ? (bundle.snapshot.library_files?.library_items ?? [])
    : [];
  const restoredLibraryRevisions = scopeSet.has('library_files')
    ? (bundle.snapshot.library_files?.library_item_revisions ?? [])
    : [];

  const { restoredBundles, allowedBundleBlobPaths, allowedRevisionSnapshotPaths } =
    validateRestoredLibraryFiles(
      scopeSet,
      libraryItems,
      restoredLibraryRevisions,
      bundle.binaryFiles,
    );

  const boards = scopeSet.has('boards_apps') ? (bundle.snapshot.boards_apps?.boards ?? []) : [];
  const routines = scopeSet.has('routines') ? (bundle.snapshot.routines?.routines ?? []) : [];
  const backupPlugins = scopeSet.has('plugins') ? (bundle.snapshot.plugins?.plugins ?? []) : [];
  const backupPluginComponents = scopeSet.has('plugins')
    ? (bundle.snapshot.plugins?.components ?? [])
    : [];
  const memoriesHasGoalCas =
    scopeSet.has('memories') && bundle.snapshot.memories?.goal_workspaces !== undefined;
  const memoriesHasAppKv =
    scopeSet.has('memories') && bundle.snapshot.memories?.app_kv !== undefined;
  const boardsHasAppKv =
    scopeSet.has('boards_apps') && bundle.snapshot.boards_apps?.app_kv !== undefined;
  const restoredGoalWorkspaces = memoriesHasGoalCas
    ? (bundle.snapshot.memories?.goal_workspaces ?? [])
    : [];
  const restoredGoalRevisions = memoriesHasGoalCas
    ? (bundle.snapshot.memories?.goal_workspace_revisions ?? [])
    : [];
  const restoredGoalFiles = memoriesHasGoalCas ? (bundle.snapshot.memories?.goal_files ?? []) : [];
  const restoredGoalReadmes = scopeSet.has('memories')
    ? (bundle.snapshot.memories?.goal_workspace_readme ?? [])
    : [];
  const restoredGoalAppKv = memoriesHasAppKv ? (bundle.snapshot.memories?.app_kv ?? []) : [];
  const restoredBoardAppKv = boardsHasAppKv ? (bundle.snapshot.boards_apps?.app_kv ?? []) : [];

  // Validate restored workspace bindings/threads before mutating anything.
  validateRestoredWorkspaceBindings(db, scopeSet, threads, goals, boards);

  // Validate Goal CAS metadata + referenced blobs and app_kv rows + spill blobs.
  const allowedWorkspaceBlobPaths = validateRestoredGoalCasAndAppKv({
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
    binaryFiles: bundle.binaryFiles,
  });

  const nowIso = new Date().toISOString();
  const {
    preparedBoardConfigJson,
    legacyBoardStateRows,
    legacyGeneratedBlobs,
    legacyStateKeysSkipped,
  } = prepareBoardConfigsAndLegacyState(db, boards, boardsHasAppKv, nowIso);

  const counts: Record<string, number> = {
    threads: threads.length,
    messages: messages.length,
    thread_summaries: summaries.length,
    thread_episodes: episodes.length,
    thread_pinned_facts: pinnedFacts.length,
    goals: goals.length,
    claims: claims.length,
    identity_docs: identityDocs.length,
    library_items: libraryItems.length,
    library_item_revisions: restoredLibraryRevisions.length,
    library_binary_files: scopeSet.has('library_files') ? bundle.binaryFiles.size : 0,
    boards: boards.length,
    app_kv_goal: restoredGoalAppKv.length,
    app_kv_board: restoredBoardAppKv.length + legacyBoardStateRows.length,
    ...(legacyStateKeysSkipped > 0
      ? { legacy_board_state_keys_skipped: legacyStateKeysSkipped }
      : {}),
    ...(runnerWorkspaceGrantsSkipped > 0
      ? { autonomy_grants_runner_workspace_skipped: runnerWorkspaceGrantsSkipped }
      : {}),
    goal_workspaces: restoredGoalWorkspaces.length,
    goal_workspace_revisions: restoredGoalRevisions.length,
    goal_files: restoredGoalFiles.length,
    goal_workspace_readme: restoredGoalReadmes.length,
    routines: routines.length,
    autonomy_grants: restoredAutonomyGrants.length,
    email_accounts: restoredEmailAccounts.length,
    plugins: backupPlugins.length,
    plugin_files: scopeSet.has('plugins')
      ? [...bundle.pluginFiles.values()].reduce((acc, map) => acc + map.size, 0)
      : 0,
  };

  return {
    bundle,
    scopeSet,
    nowIso,
    restoredModelConfig,
    restoredAutonomyGrants,
    restoredEmailAccounts,
    threads,
    messages,
    summaries,
    episodes,
    pinnedFacts,
    goals,
    claims,
    identityDocs,
    libraryItems,
    restoredLibraryRevisions,
    restoredBundles,
    allowedBundleBlobPaths,
    allowedRevisionSnapshotPaths,
    boards,
    routines,
    backupPlugins,
    backupPluginComponents,
    memoriesHasGoalCas,
    memoriesHasAppKv,
    boardsHasAppKv,
    restoredGoalWorkspaces,
    restoredGoalRevisions,
    restoredGoalFiles,
    restoredGoalReadmes,
    restoredGoalAppKv,
    restoredBoardAppKv,
    allowedWorkspaceBlobPaths,
    preparedBoardConfigJson,
    legacyBoardStateRows,
    legacyGeneratedBlobs,
    counts,
  };
}

import { existsSync, rmSync } from 'node:fs';
import type { DatabaseSync } from 'node:sqlite';
import { AiloraError } from '@ailora/protocol';
import {
  ensureSharedWorkspaceLayout,
  syncAllActiveGoalWorkspaces,
} from '../../config/shared-workspace.js';
import {
  appendAuditLog,
  appendEventLog,
  pruneLibraryRevisionFilesForItem,
  rebuildSearchIndex,
  withImmediateTx,
  writeCasBlob,
  writeSafeRevisionFile,
} from '../../db/index.js';
import { resolveSafeDataPath, writeLibraryFile } from '../library-fs.js';
import { buildRestorePreflightPlan } from './preflight.js';
import {
  clearRunnerAndStaleGrantsTx,
  restoreConversationsTx,
  restoreLibraryTx,
} from './restore-conversations.js';
import { restorePluginsTx } from './restore-plugins.js';
import { restoreSettingsTx } from './restore-settings.js';
import {
  restoreAppKvTx,
  restoreBoardsTx,
  restoreClaimsAndIdentityDocsTx,
  restoreGoalParentLinksTx,
  restoreGoalReadmesTx,
  restoreGoalsAndCasTx,
  restoreRoutinesTx,
} from './restore-workspace.js';
import {
  SAFE_BACKUP_BINARY_PREFIXES,
  isBlockedBackupBinaryPath,
  type BackupScope,
  type RestoreBackupOptions,
  type RestorePreflightPlan,
} from './types.js';

function stageRestoreFilesToDisk(
  workspaceDataDir: string,
  plan: RestorePreflightPlan,
  newlyWrittenRevisionPaths: string[],
  newlyWrittenBlobPaths: string[],
): void {
  const {
    scopeSet,
    bundle,
    allowedBundleBlobPaths,
    allowedRevisionSnapshotPaths,
    allowedWorkspaceBlobPaths,
    legacyGeneratedBlobs,
  } = plan;

  if (scopeSet.has('library_files')) {
    for (const storagePath of allowedRevisionSnapshotPaths) {
      const data = bundle.binaryFiles.get(storagePath);
      if (!data) continue;
      const targetAbs = resolveSafeDataPath(workspaceDataDir, storagePath).absPath;
      const existedBefore = existsSync(targetAbs);
      const writtenAbs = writeSafeRevisionFile(workspaceDataDir, storagePath, data);
      if (!existedBefore) newlyWrittenRevisionPaths.push(writtenAbs);
    }
    for (const [storagePath, data] of bundle.binaryFiles.entries()) {
      let canonicalRel: string;
      try {
        canonicalRel = resolveSafeDataPath(workspaceDataDir, storagePath).relPosix.replace(
          /^\/+/,
          '',
        );
      } catch {
        continue;
      }
      if (canonicalRel.startsWith('data/')) continue;
      if (canonicalRel.startsWith('library-revisions/')) continue;
      if (!SAFE_BACKUP_BINARY_PREFIXES.some((prefix) => canonicalRel.startsWith(prefix))) {
        continue;
      }
      if (isBlockedBackupBinaryPath(canonicalRel)) {
        continue;
      }
      if (canonicalRel.startsWith('bundles/') && !allowedBundleBlobPaths.has(canonicalRel)) {
        continue;
      }
      try {
        writeLibraryFile(workspaceDataDir, canonicalRel, data);
      } catch {
        // Ignore unsafe paths cleanly
      }
    }
  }

  for (const storagePath of allowedWorkspaceBlobPaths) {
    const data = bundle.binaryFiles.get(storagePath);
    if (!data) continue;
    const targetAbs = resolveSafeDataPath(workspaceDataDir, storagePath).absPath;
    const existedBefore = existsSync(targetAbs);
    const written = writeCasBlob(workspaceDataDir, storagePath, data);
    if (!existedBefore) newlyWrittenBlobPaths.push(written.absPath);
  }
  for (const [storagePath, data] of legacyGeneratedBlobs) {
    const targetAbs = resolveSafeDataPath(workspaceDataDir, storagePath).absPath;
    const existedBefore = existsSync(targetAbs);
    const written = writeCasBlob(workspaceDataDir, storagePath, data);
    if (!existedBefore) newlyWrittenBlobPaths.push(written.absPath);
  }
}

export async function planAndRestoreBackup(
  db: DatabaseSync,
  workspaceDataDir: string,
  input:
    | {
        readonly format: 'zip';
        readonly zipBuffer: Buffer;
        readonly scopes?: readonly BackupScope[] | undefined;
      }
    | {
        readonly format: 'legacy_json';
        readonly data: Record<string, unknown>;
        readonly scopes?: readonly BackupScope[] | undefined;
      },
  dryRun: boolean,
  options: RestoreBackupOptions = {},
): Promise<{
  readonly ok: boolean;
  readonly dry_run: boolean;
  readonly scopes: readonly BackupScope[];
  readonly counts: Record<string, number>;
  readonly restored_at?: string | undefined;
}> {
  const plan = await buildRestorePreflightPlan(db, input, options);

  if (dryRun) {
    return {
      ok: true,
      dry_run: true,
      scopes: plan.bundle.scopes,
      counts: plan.counts,
    };
  }

  const restoredLibraryItemIds = plan.scopeSet.has('library_files')
    ? plan.libraryItems.map((item) => String(item['id'] ?? '')).filter(Boolean)
    : [];
  const newlyWrittenRevisionPaths: string[] = [];
  const newlyWrittenBlobPaths: string[] = [];

  try {
    stageRestoreFilesToDisk(
      workspaceDataDir,
      plan,
      newlyWrittenRevisionPaths,
      newlyWrittenBlobPaths,
    );
    withImmediateTx(db, () => {
      clearRunnerAndStaleGrantsTx(db, plan.scopeSet, plan.counts, plan.nowIso);
      const threadResolver = restoreConversationsTx(db, plan);
      restoreLibraryTx(db, plan, restoredLibraryItemIds);
      restoreBoardsTx(db, plan);
      restoreGoalsAndCasTx(db, plan, threadResolver.resolveRestoredThreadId);
      restoreAppKvTx(db, plan);
      restoreClaimsAndIdentityDocsTx(db, plan);
      restoreRoutinesTx(db, plan, threadResolver);
      restoreGoalParentLinksTx(db, plan.goals);
      restoreSettingsTx(db, plan, options);
      restorePluginsTx(db, workspaceDataDir, plan, options);
      restoreGoalReadmesTx(db, plan);

      const fkViolations = db.prepare('PRAGMA foreign_key_check').all();
      if (fkViolations.length > 0) {
        throw new AiloraError('ERR_TX_INVARIANT', 'Backup restore failed foreign_key_check', {
          details: { violations: fkViolations.slice(0, 10) },
        });
      }

      // ADR-0077: rebuild derived CJK search projections from restored messages/claims.
      rebuildSearchIndex(db, workspaceDataDir);

      appendAuditLog(db, {
        actor: 'user',
        plane: 'interaction',
        action: 'backup.restored',
        targetRef: 'workspace',
        metadata: plan.counts,
        timestamp: plan.nowIso,
      });
      appendEventLog(db, {
        eventType: 'settings.updated',
        entityType: 'user_state',
        entityId: '1',
        payload: { restored_at: plan.nowIso, scopes: plan.bundle.scopes },
        createdAt: plan.nowIso,
      });
    });
    for (const itemId of new Set(restoredLibraryItemIds)) {
      pruneLibraryRevisionFilesForItem(db, workspaceDataDir, itemId);
    }
    // ADR-0123: Ensure clean canonical shared workspace layout exists and project restored active
    // Goal workspaces into `<dataDir>/workspace/goals/<goal-id>/`.
    ensureSharedWorkspaceLayout(workspaceDataDir);
    if (plan.scopeSet.has('memories')) {
      try {
        syncAllActiveGoalWorkspaces(db, workspaceDataDir);
      } catch {
        // Best-effort Goal workspace projection after DB commit.
      }
    }
  } catch (err) {
    // A failed DB restore must not leave newly written CAS/revision blobs unreferenced on disk.
    for (const absPath of [...newlyWrittenBlobPaths, ...newlyWrittenRevisionPaths]) {
      try {
        if (existsSync(absPath)) rmSync(absPath, { force: true });
      } catch {
        // Housekeeping GC remains the safety net.
      }
    }
    throw err;
  }

  return {
    ok: true,
    dry_run: false,
    scopes: plan.bundle.scopes,
    counts: plan.counts,
    restored_at: plan.nowIso,
  };
}
